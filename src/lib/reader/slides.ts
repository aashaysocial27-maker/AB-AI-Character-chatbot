"use client";

import JSZip from "jszip";
import { hashFile, toLines, type RawItem } from "./extract";
import { openPdf, type PdfDocument } from "./pdfjs";
import type { Slide, StoredDeck } from "./types";

/**
 * Reads presentations in the browser.
 *
 * - .pptx: unzipped with JSZip; slide order, text (with bullet levels and
 *   tables), speaker notes and pictures are read from the slide XML.
 * - .pdf (a deck saved as PDF): each page is a slide; its text comes from
 *   pdf.js and the page itself is shown and sent to the AI as a picture.
 */

const NS = {
  p: "http://schemas.openxmlformats.org/presentationml/2006/main",
  a: "http://schemas.openxmlformats.org/drawingml/2006/main",
  r: "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  rel: "http://schemas.openxmlformats.org/package/2006/relationships",
};

const IMAGE_EXT: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

function xml(text: string): Document {
  return new DOMParser().parseFromString(text, "application/xml");
}

/** "ppt/slides" + "../media/image1.png" → "ppt/media/image1.png" */
function resolvePath(dir: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const parts = dir.split("/").filter(Boolean);
  for (const seg of target.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

async function readRels(zip: JSZip, partPath: string): Promise<Map<string, { target: string; type: string }>> {
  const dir = partPath.slice(0, partPath.lastIndexOf("/"));
  const name = partPath.slice(partPath.lastIndexOf("/") + 1);
  const file = zip.file(`${dir}/_rels/${name}.rels`);
  const map = new Map<string, { target: string; type: string }>();
  if (!file) return map;
  const doc = xml(await file.async("string"));
  for (const r of Array.from(doc.getElementsByTagNameNS(NS.rel, "Relationship"))) {
    if (r.getAttribute("TargetMode") === "External") continue;
    map.set(r.getAttribute("Id") ?? "", {
      target: resolvePath(dir, r.getAttribute("Target") ?? ""),
      type: r.getAttribute("Type") ?? "",
    });
  }
  return map;
}

const textOf = (el: Element) =>
  Array.from(el.getElementsByTagNameNS(NS.a, "t"))
    .map((t) => t.textContent ?? "")
    .join("")
    .replace(/\s+/g, " ")
    .trim();

/** Text of one shape (or table) as lines with bullet levels. */
function shapeLines(sp: Element): { text: string; level: number }[] {
  const out: { text: string; level: number }[] = [];
  for (const p of Array.from(sp.getElementsByTagNameNS(NS.a, "p"))) {
    const text = textOf(p);
    if (!text) continue;
    const lvl = Number(p.getElementsByTagNameNS(NS.a, "pPr")[0]?.getAttribute("lvl") ?? 0);
    out.push({ text, level: Number.isFinite(lvl) ? Math.min(lvl, 4) : 0 });
  }
  return out;
}

function placeholderType(sp: Element): string | null {
  const ph = sp.getElementsByTagNameNS(NS.p, "ph")[0];
  return ph ? (ph.getAttribute("type") ?? "body") : null;
}

export async function parsePptx(file: File): Promise<StoredDeck> {
  const buffer = await file.arrayBuffer();
  const zip = await JSZip.loadAsync(buffer);
  const presFile = zip.file("ppt/presentation.xml");
  if (!presFile) throw new Error("This is not a PowerPoint (.pptx) file.");
  const pres = xml(await presFile.async("string"));
  const presRels = await readRels(zip, "ppt/presentation.xml");

  const slides: Slide[] = [];
  for (const sldId of Array.from(pres.getElementsByTagNameNS(NS.p, "sldId"))) {
    const rid = sldId.getAttributeNS(NS.r, "id") ?? sldId.getAttribute("r:id") ?? "";
    const path = presRels.get(rid)?.target;
    const slideFile = path ? zip.file(path) : null;
    if (!path || !slideFile) continue;
    const doc = xml(await slideFile.async("string"));
    if (doc.documentElement.getAttribute("show") === "0") continue; // hidden slide
    const rels = await readRels(zip, path);

    let title = "";
    const lines: { text: string; level: number }[] = [];
    for (const sp of Array.from(doc.getElementsByTagNameNS(NS.p, "sp"))) {
      const type = placeholderType(sp);
      const spLines = shapeLines(sp);
      if (!spLines.length) continue;
      if ((type === "title" || type === "ctrTitle") && !title) title = spLines.map((l) => l.text).join(" ");
      else if (type === "sldNum" || type === "dt" || type === "ftr") continue;
      else lines.push(...spLines);
    }
    // Tables: one line per row, cells separated by " | ".
    for (const tbl of Array.from(doc.getElementsByTagNameNS(NS.a, "tbl"))) {
      for (const tr of Array.from(tbl.getElementsByTagNameNS(NS.a, "tr"))) {
        const cells = Array.from(tr.getElementsByTagNameNS(NS.a, "tc")).map(textOf);
        if (cells.some(Boolean)) lines.push({ text: cells.join(" | "), level: 0 });
      }
    }

    // Speaker notes.
    let notes: string | undefined;
    for (const rel of rels.values()) {
      if (!rel.type.endsWith("/notesSlide")) continue;
      const nf = zip.file(rel.target);
      if (!nf) continue;
      const nd = xml(await nf.async("string"));
      const body = Array.from(nd.getElementsByTagNameNS(NS.p, "sp")).filter((sp) => placeholderType(sp) === "body");
      notes = body.flatMap(shapeLines).map((l) => l.text).join("\n").trim() || undefined;
    }

    // Pictures referenced on the slide (largest first, at most 4).
    const images: Blob[] = [];
    const seen = new Set<string>();
    for (const blip of Array.from(doc.getElementsByTagNameNS(NS.a, "blip"))) {
      const embed = blip.getAttributeNS(NS.r, "embed") ?? blip.getAttribute("r:embed");
      const rel = embed ? rels.get(embed) : undefined;
      if (!rel || seen.has(rel.target)) continue;
      seen.add(rel.target);
      const type = IMAGE_EXT[rel.target.split(".").pop()?.toLowerCase() ?? ""];
      const f = zip.file(rel.target);
      if (!type || !f) continue;
      const data = await f.async("uint8array");
      if (data.byteLength < 2000 || data.byteLength > 8_000_000) continue; // skip icons and huge files
      images.push(new Blob([data as BlobPart], { type }));
    }
    images.sort((a, b) => b.size - a.size);

    slides.push({
      title: title || lines[0]?.text.slice(0, 80) || `Slide ${slides.length + 1}`,
      lines: title ? lines : lines.slice(lines[0] ? 1 : 0),
      notes,
      images: images.slice(0, 4),
    });
  }
  if (slides.length === 0) throw new Error("No slides found in this file.");

  let deckTitle = file.name.replace(/\.pptx$/i, "").replace(/[_-]+/g, " ").trim();
  const core = zip.file("docProps/core.xml");
  if (core) {
    const t = xml(await core.async("string")).getElementsByTagNameNS("http://purl.org/dc/elements/1.1/", "title")[0]?.textContent?.trim();
    if (t && !/^(powerpoint presentation|presentation\d*)$/i.test(t)) deckTitle = t;
  }

  return { kind: "slides", id: `s${await hashFile(buffer)}`, title: deckTitle, source: "pptx", slides, file, addedAt: Date.now() };
}

export async function parsePdfDeck(file: File, onProgress?: (done: number, total: number) => void): Promise<StoredDeck> {
  const buffer = await file.arrayBuffer();
  const [id, { doc, close }] = await Promise.all([hashFile(buffer), openPdf(buffer)]);
  try {
    const slides: Slide[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const [, , , y1] = page.view;
      const content = await page.getTextContent();
      const lines = toLines(content.items as RawItem[], y1, content.styles as Record<string, { fontFamily?: string }>).filter(
        (l) => !/^\s*\d{1,3}\s*$/.test(l.text), // slide numbers
      );
      // The title is the largest text in the top half of the slide.
      const top = lines.filter((l) => l.y < (page.view[3] - page.view[1]) * 0.5);
      const titleLine = [...(top.length ? top : lines)].sort((a, b) => b.h - a.h)[0];
      const minX = Math.min(...lines.map((l) => l.x), Infinity);
      slides.push({
        title: titleLine?.text.slice(0, 120) || `Slide ${i}`,
        lines: lines
          .filter((l) => l !== titleLine)
          .map((l) => ({ text: l.text, level: Math.max(0, Math.min(3, Math.round((l.x - minX) / Math.max(12, l.h * 1.6)))) })),
      });
      page.cleanup();
      onProgress?.(i, doc.numPages);
    }
    let title = file.name.replace(/\.pdf$/i, "").replace(/[_-]+/g, " ").trim();
    try {
      const info = (await doc.getMetadata()).info as { Title?: string };
      if (info.Title?.trim() && !/^(untitled|powerpoint presentation)|\.(pptx?|pdf|key)$/i.test(info.Title.trim())) title = info.Title.trim();
    } catch {
      // keep file name
    }
    return { kind: "slides", id: `s${id}`, title, source: "pdf", slides, file, addedAt: Date.now() };
  } finally {
    close();
  }
}

/** All the text of a slide (title, bullets, notes) for the AI. */
export function slideText(slide: Slide): string {
  const body = slide.lines.map((l) => `${"  ".repeat(l.level)}- ${l.text}`).join("\n");
  return [`Title: ${slide.title}`, body, slide.notes ? `Speaker notes:\n${slide.notes}` : ""].filter(Boolean).join("\n");
}

// ---------- pictures for the AI ----------

export interface SlideImage {
  mediaType: "image/jpeg";
  data: string;
}

function canvasToJpeg(canvas: HTMLCanvasElement, quality = 0.72): SlideImage {
  const url = canvas.toDataURL("image/jpeg", quality);
  return { mediaType: "image/jpeg", data: url.slice(url.indexOf(",") + 1) };
}

/** A PDF page rendered as a JPEG about 1280 px wide. */
export async function renderPdfSlide(doc: PdfDocument, pageNumber: number, maxWidth = 1280): Promise<SlideImage> {
  const page = await doc.getPage(pageNumber);
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(2.5, maxWidth / base.width);
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, viewport }).promise;
  return canvasToJpeg(canvas);
}

/** A picture from a PowerPoint slide, scaled down to at most 1024 px. */
export async function shrinkImage(blob: Blob, max = 1024): Promise<SlideImage | null> {
  try {
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
    if (bitmap.width < 48 || bitmap.height < 48) return null;
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return canvasToJpeg(canvas);
  } catch {
    return null;
  }
}
