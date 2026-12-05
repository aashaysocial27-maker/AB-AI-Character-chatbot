"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Captions,
  Check,
  ChevronDown,
  ChevronUp,
  GraduationCap,
  LayoutList,
  LoaderCircle,
  Maximize2,
  Minimize2,
  PanelLeftClose,
  Play,
  RotateCcw,
  Scan,
  Sparkles,
  X,
} from "lucide-react";
import { getProvider, type ProviderId } from "@/lib/providers";
import { useSessionKey } from "@/lib/useSessionKey";
import { streamAsk } from "@/lib/reader/ask";
import { splitUnits } from "@/lib/reader/layout";
import { openPdf, type PdfDocument } from "@/lib/reader/pdfjs";
import { setSummary } from "@/lib/reader/progress";
import {
  parseExplanation,
  partsText,
  pdfSlideParts,
  pptxSlideParts,
  PPTX_VISIBLE_LINES,
  renderPdfSlide,
  shrinkImage,
  slideText,
  type SlideImage,
  type SlidePart,
} from "@/lib/reader/slides";
import {
  getAiSettings,
  getProgress,
  getVoiceSettings,
  setAiSettings,
  setProgress,
  setVoiceSettings,
  type VoiceSettings,
} from "@/lib/reader/storage";
import type { Slide, StoredDeck } from "@/lib/reader/types";
import { useSpeech, useVoices } from "@/lib/reader/useSpeech";
import { AskPanel } from "./AskPanel";
import { PageView } from "./PageView";
import { PlayerBar } from "./PlayerBar";
import { SlidePointer, type Box } from "./SlidePointer";

type Depth = "quick" | "standard" | "deep";

const DEPTHS: { id: Depth; label: string }[] = [
  { id: "quick", label: "Quick" },
  { id: "standard", label: "Standard" },
  { id: "deep", label: "In depth" },
];

const QUICK_SLIDE = [
  { label: "Explain it more simply", prompt: "Explain this slide again in simpler words, with an everyday example." },
  { label: "Give me an example", prompt: "Give me a real-world example of the idea on this slide." },
  { label: "Quiz me", prompt: "Ask me one question to check I understood this slide. Wait for my answer." },
  { label: "Summarise the deck so far", prompt: "Summarise the key points of the slides up to this one." },
];

const DEFAULT_AI = { provider: "anthropic" as ProviderId, model: "claude-sonnet-5-5" };

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function writeJson(key: string, value: unknown) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // storage full or blocked
  }
}

/**
 * Presentation mode: each slide is understood by the AI (from the slide
 * picture, its text and speaker notes) and explained out loud like a teacher,
 * then the next slide follows.
 */
export function SlideReader({ deck, onClose }: { deck: StoredDeck; onClose: () => void }) {
  const n = deck.slides.length;
  const saved = useMemo(() => getProgress(deck.id), [deck.id]);
  const [slideIdx, setSlideIdx] = useState(() => (saved && saved.chapter < n ? saved.chapter : 0));
  const [resumeFrom, setResumeFrom] = useState<number | null>(() => (saved && saved.chapter > 0 && saved.chapter < n ? saved.chapter : null));
  const [depth, setDepthState] = useState<Depth>(() => readJson<Depth>("reader:slide-depth", "standard"));
  const [autoAdvance, setAutoAdvance] = useState(() => readJson<boolean>("reader:slide-auto", true));
  const [scripts, setScripts] = useState<Record<string, string>>(() => readJson(`reader:narr:${deck.id}`, {}));
  const [streaming, setStreaming] = useState<{ key: string; text: string } | null>(null);
  /** Explanations being written right now (by "depth:slide" key). */
  const [working, setWorking] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<Set<number>>(() => new Set(readJson<number[]>(`reader:slides-done:${deck.id}`, [])));
  const [panel, setPanel] = useState<"slides" | "ask" | null>(null);
  /** Desktop: show the slide list on the left. */
  const [showList, setShowList] = useState(() => readJson<boolean>("reader:slide-list", true));
  /** The teacher's explanation as a full transcript, or as a one-line caption under the slide. */
  const [transcriptOpen, setTranscriptOpen] = useState(() => readJson<boolean>("reader:slide-transcript", false));
  const [fullscreen, setFullscreen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  // Voice and AI settings are shared with the book reader.
  const { voices, supported } = useVoices();
  const [voiceSettings, setVoiceState] = useState<VoiceSettings>(getVoiceSettings);
  const [openaiKey, setOpenaiKey] = useSessionKey("openai");
  const [ai] = useState(() => {
    const s = getAiSettings();
    return s && getProvider(s.provider) ? (s as { provider: ProviderId; model: string }) : DEFAULT_AI;
  });
  const [providerId, setProviderId] = useState<ProviderId>(ai.provider);
  const [model, setModel] = useState(ai.model);
  const [apiKey, setApiKey] = useSessionKey(providerId);

  const updateVoice = (patch: Partial<VoiceSettings>) =>
    setVoiceState((v) => {
      const next = { ...v, ...patch };
      setVoiceSettings(next);
      return next;
    });
  const voice = useMemo(
    () => voices.find((v) => v.voiceURI === voiceSettings.voiceURI) ?? voices[0] ?? null,
    [voices, voiceSettings.voiceURI],
  );

  // The PDF, opened once, for turning slides into pictures for the AI.
  const pdfDoc = useRef<Promise<PdfDocument> | null>(null);
  useEffect(() => {
    if (deck.source !== "pdf") return;
    let close: (() => void) | null = null;
    pdfDoc.current = deck.file.arrayBuffer().then(openPdf).then((o) => {
      close = o.close;
      return o.doc;
    });
    return () => {
      close?.();
      pdfDoc.current = null;
    };
  }, [deck]);

  // Numbered parts of each slide (with positions for PDF), for the pointer.
  const partsCache = useRef(new Map<number, Promise<SlidePart[]>>());
  const partsFor = useCallback(
    (i: number): Promise<SlidePart[]> => {
      let p = partsCache.current.get(i);
      if (!p) {
        p =
          deck.source === "pdf" && pdfDoc.current
            ? pdfDoc.current.then((d) => pdfSlideParts(d, i + 1)).catch(() => [])
            : Promise.resolve(pptxSlideParts(deck.slides[i]));
        partsCache.current.set(i, p);
      }
      return p;
    },
    [deck],
  );
  const [slideParts, setSlideParts] = useState<{ slide: number; parts: SlidePart[] } | null>(null);
  useEffect(() => {
    let live = true;
    void partsFor(slideIdx).then((parts) => live && setSlideParts({ slide: slideIdx, parts }));
    return () => {
      live = false;
    };
  }, [partsFor, slideIdx]);

  const slide = deck.slides[slideIdx];
  const key = (i: number) => `${depth}:${i}`;
  const script = scripts[key(slideIdx)] ?? "";

  // The explanation as speakable sentences, each with the slide parts it points at.
  const parsed = useMemo(() => parseExplanation(script, splitUnits), [script]);
  const { units, unitParagraph, unitParts } = useMemo(() => {
    const u: string[] = [];
    const para: number[] = [];
    const pts: number[][] = [];
    parsed.forEach((p, pi) =>
      p.forEach((s) => {
        u.push(s.text);
        para.push(pi);
        pts.push(s.parts);
      }),
    );
    return { units: u, unitParagraph: para, unitParts: pts };
  }, [parsed]);
  const paragraphEnds = useMemo(() => unitParagraph.map((p, i) => unitParagraph[i + 1] !== p), [unitParagraph]);

  const autoplay = useRef(false);
  const pendingPlay = useRef<number | null>(null);
  /** Bumped when an explanation is ready, so a waiting slide starts playing even if its text was cached. */
  const [playTick, setPlayTick] = useState(0);

  const markDone = (i: number) =>
    setDone((prev) => {
      if (prev.has(i)) return prev;
      const next = new Set(prev).add(i);
      writeJson(`reader:slides-done:${deck.id}`, [...next]);
      return next;
    });

  const speech = useSpeech({
    units,
    paragraphEnds,
    engine: voiceSettings.engine,
    style: "teacher",
    voice,
    rate: voiceSettings.rate,
    pitch: voiceSettings.pitch,
    openai: { apiKey: openaiKey, voice: voiceSettings.openaiVoice, model: voiceSettings.openaiModel },
    onFinished: () => {
      markDone(slideIdx);
      if (autoAdvance && slideIdx < n - 1) {
        autoplay.current = true;
        setSlideIdx(slideIdx + 1);
      }
    },
    onError: (m) => setToast(m),
  });

  // ---- getting the teacher's explanation for a slide ----
  const inflight = useRef(new Map<string, Promise<string>>());
  const scriptsRef = useRef(scripts);
  useEffect(() => {
    scriptsRef.current = scripts;
  });

  const imagesFor = useCallback(
    async (s: Slide, i: number): Promise<SlideImage[]> => {
      try {
        if (deck.source === "pdf" && pdfDoc.current) return [await renderPdfSlide(await pdfDoc.current, i + 1)];
        const out: SlideImage[] = [];
        for (const blob of (s.images ?? []).slice(0, 3)) {
          const img = await shrinkImage(blob);
          if (img) out.push(img);
        }
        return out;
      } catch {
        return []; // explain from the text alone
      }
    },
    [deck.source],
  );

  const ensureScript = useCallback(
    (i: number, d: Depth = depth): Promise<string> => {
      const k = `${d}:${i}`;
      const have = scriptsRef.current[k];
      if (have) return Promise.resolve(have);
      const running = inflight.current.get(k);
      if (running) return running;

      const job = (async () => {
        const s = deck.slides[i];
        const [images, parts] = await Promise.all([imagesFor(s, i), partsFor(i)]);
        // The three slides before this one, so the explanation flows on from them.
        const earlier = Array.from({ length: Math.min(3, i) }, (_, k2) => i - Math.min(3, i) + k2)
          .map((j) => {
            const sc = scriptsRef.current[`${d}:${j}`];
            return `Slide ${j + 1}: ${deck.slides[j].title}${sc ? ` — ${sc.slice(0, 280)}…` : ""}`;
          })
          .join("\n");
        let text = "";
        for await (const chunk of streamAsk(
          {
            provider: providerId,
            model,
            task: "slide",
            bookTitle: deck.title,
            chapterTitle: `slide ${i + 1} of ${n}: ${s.title}`,
            context: earlier,
            passage: parts.length ? `${slideText(s)}\n\nNumbered parts of the slide (for pointing):\n${partsText(parts)}` : slideText(s),
            depth: d,
            pointers: parts.length > 0,
            images,
            messages: [{ role: "user", text: "Please explain this slide to me." }],
          },
          apiKey,
          new AbortController().signal,
        )) {
          text += chunk;
          setStreaming({ key: k, text });
        }
        text = text.replace(/[*#_`>]/g, "").trim();
        if (!text) throw new Error("The AI returned an empty explanation. Try again.");
        setScripts((prev) => {
          const next = { ...prev, [k]: text };
          writeJson(`reader:narr:${deck.id}`, next);
          return next;
        });
        setStreaming((cur) => (cur?.key === k ? null : cur));
        return text;
      })();
      inflight.current.set(k, job);
      setWorking((w) => new Set(w).add(k));
      job
        .catch(() => setStreaming((cur) => (cur?.key === k ? null : cur)))
        .finally(() => {
          inflight.current.delete(k);
          setWorking((w) => {
            const next = new Set(w);
            next.delete(k);
            return next;
          });
        });
      return job;
    },
    [apiKey, deck, depth, imagesFor, model, n, partsFor, providerId],
  );

  /** Explain slide i (if needed) and start narrating it as soon as the text is ready. */
  const startSlide = useCallback(
    (i: number) => {
      setError(null);
      pendingPlay.current = i;
      ensureScript(i)
        .then(() => {
          setPlayTick((t) => t + 1);
          // Prepare the next slide while this one is being explained.
          if (i + 1 < n) void ensureScript(i + 1).catch(() => {});
        })
        .catch((e: unknown) => {
          pendingPlay.current = null;
          const msg = e instanceof Error ? e.message : "Could not explain this slide.";
          setError(msg);
          if (/key/i.test(msg)) setPanel("ask");
        });
    },
    [ensureScript, n],
  );

  // When the explanation for the slide waiting to play is ready, play it.
  useEffect(() => {
    if (pendingPlay.current === slideIdx && units.length > 0) {
      pendingPlay.current = null;
      speech.speakFrom(0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [units, slideIdx, playTick]);

  // Slide changed: stop, and carry on narrating if we were.
  const lastSlide = useRef(slideIdx);
  useEffect(() => {
    if (lastSlide.current === slideIdx) return;
    lastSlide.current = slideIdx;
    speech.stop();
    setError(null);
    if (autoplay.current) {
      autoplay.current = false;
      startSlide(slideIdx);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slideIdx]);

  // Remember the place and keep the library card current.
  useEffect(() => {
    setProgress(deck.id, { chapter: slideIdx, unit: speech.index, updatedAt: Date.now() });
  }, [deck.id, slideIdx, speech.index]);
  useEffect(() => {
    setSummary(deck.id, { percent: (done.size / n) * 100, pagesRead: done.size, pageCount: n, chaptersDone: done.size, chapterCount: n });
  }, [deck.id, done, n]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  function goSlide(i: number) {
    if (i < 0 || i >= n || i === slideIdx) return;
    autoplay.current = speech.status === "playing" || pendingPlay.current !== null;
    pendingPlay.current = null;
    setResumeFrom(null);
    setSlideIdx(i);
  }

  function togglePlay() {
    setResumeFrom(null);
    if (units.length === 0) {
      if (!inflight.current.has(key(slideIdx))) startSlide(slideIdx);
      return;
    }
    speech.toggle();
  }

  function explainAgain() {
    speech.stop();
    setScripts((prev) => {
      const next = { ...prev };
      delete next[key(slideIdx)];
      scriptsRef.current = next;
      writeJson(`reader:narr:${deck.id}`, next);
      return next;
    });
    startSlide(slideIdx);
  }

  // Space = play/pause, arrows = slides.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest("input, textarea, select, button, [contenteditable]")) return;
      if (e.key === " ") togglePlay();
      else if (e.key === "ArrowRight" || e.key === "PageDown") goSlide(slideIdx + 1);
      else if (e.key === "ArrowLeft" || e.key === "PageUp") goSlide(slideIdx - 1);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // Highlight the sentence being spoken in the transcript.
  const transcript = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = transcript.current;
    if (!root) return;
    root.querySelectorAll(".is-reading").forEach((el) => el.classList.remove("is-reading"));
    const el = root.querySelector<HTMLElement>(`[data-u="${speech.index}"]`);
    if (!el || speech.status === "idle") return;
    el.classList.add("is-reading");
    el.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [speech.index, speech.status, script]);

  const live = streaming?.key === key(slideIdx) ? streaming.text : null;
  const loading = !script && (live !== null || working.has(key(slideIdx)));
  const deckOutline = useCallback(
    () =>
      deck.slides
        .map((s, i) => `Slide ${i + 1}: ${slideText(s)}${scripts[key(i)] ? `\nTeacher's explanation: ${scripts[key(i)]}` : ""}`)
        .join("\n\n")
        .slice(0, 100_000),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [deck, scripts, depth],
  );

  const headerBtn = (active: boolean) =>
    `inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors ${
      active ? "bg-ink text-white" : "text-ink/75 hover:bg-white hover:text-ink"
    }`;

  const toggleList = () => {
    if (window.innerWidth < 1024) return setPanel(panel === "slides" ? null : "slides");
    setShowList((v) => {
      writeJson("reader:slide-list", !v);
      return !v;
    });
  };
  const toggleTranscript = (open = !transcriptOpen) => {
    setTranscriptOpen(open);
    writeJson("reader:slide-transcript", open);
  };
  /** Hide everything except the slide, the caption and the player. */
  const focusSlide = () => {
    setShowList(false);
    writeJson("reader:slide-list", false);
    toggleTranscript(false);
    setPanel(null);
  };
  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen?.();
    else void document.documentElement.requestFullscreen?.().catch(() => {});
  };
  useEffect(() => {
    const on = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", on);
    return () => document.removeEventListener("fullscreenchange", on);
  }, []);
  const focused = !showList && !transcriptOpen && panel !== "ask";
  // What the teacher points at: the parts tagged on the current sentence, or
  // the last ones pointed at earlier in this explanation.
  const pointIds = useMemo(() => {
    if (speech.status === "idle" || !units.length) return null;
    for (let k = Math.min(speech.index, unitParts.length - 1); k >= 0; k--) {
      if (unitParts[k]?.length) return unitParts[k];
    }
    return null;
  }, [speech.status, speech.index, unitParts, units.length]);
  const pointerBox = useMemo((): Box | null => {
    if (!pointIds || !slideParts || slideParts.slide !== slideIdx) return null;
    const boxes = slideParts.parts.filter((p) => pointIds.includes(p.id) && p.box).map((p) => p.box!);
    if (!boxes.length) return null;
    return {
      x0: Math.min(...boxes.map((b) => b.x0)),
      y0: Math.min(...boxes.map((b) => b.y0)),
      x1: Math.max(...boxes.map((b) => b.x1)),
      y1: Math.max(...boxes.map((b) => b.y1)),
    };
  }, [pointIds, slideParts, slideIdx]);

  const caption =
    speech.status !== "idle" && units[speech.index]
      ? units[speech.index]
      : live
        ? "Looking at the slide and preparing the explanation…"
        : loading
          ? "Looking at the slide and preparing the explanation…"
          : script
            ? "Explanation ready. Press Read aloud to hear it."
            : "";

  const slideList = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="border-b border-line px-4 py-3">
        <div className="flex items-center justify-between">
          <h2 className="flex items-center gap-1.5 text-sm font-semibold">
            <LayoutList className="size-4" strokeWidth={1.75} aria-hidden /> Slides
          </h2>
          <button type="button" onClick={() => setPanel(null)} className="grid size-8 place-items-center rounded-full text-muted hover:bg-page lg:hidden" aria-label="Close">
            <X className="size-4" strokeWidth={1.75} />
          </button>
          <button type="button" onClick={toggleList} className="hidden size-8 place-items-center rounded-full text-muted hover:bg-page hover:text-ink lg:grid" aria-label="Hide slide list" title="Hide slide list">
            <PanelLeftClose className="size-4" strokeWidth={1.75} />
          </button>
        </div>
        <div className="mt-2 flex items-baseline justify-between text-xs">
          <span className="font-medium">
            {done.size} of {n} slides explained
          </span>
          <span className="tabular-nums text-muted">{Math.round((done.size / n) * 100)}%</span>
        </div>
        <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-line">
          <div className="h-full rounded-full bg-[#2e9e6a] transition-[width]" style={{ width: `${(done.size / n) * 100}%` }} />
        </div>
      </div>
      <ol className="min-h-0 flex-1 overflow-y-auto p-2">
        {deck.slides.map((s, i) => (
          <li key={i}>
            <button
              type="button"
              onClick={() => {
                goSlide(i);
                if (window.innerWidth < 1024) setPanel(null);
              }}
              aria-current={i === slideIdx ? "true" : undefined}
              className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-sm ${i === slideIdx ? "bg-ink text-white" : "text-ink/85 hover:bg-page"}`}
            >
              <span
                className={`grid size-6 shrink-0 place-items-center rounded-md text-[11px] tabular-nums ${
                  done.has(i) ? "bg-[#2e9e6a] text-white" : i === slideIdx ? "bg-white/15" : "bg-page text-muted"
                }`}
              >
                {done.has(i) ? <Check className="size-3.5" strokeWidth={3} /> : i + 1}
              </span>
              <span className="min-w-0 flex-1 truncate leading-snug">{s.title}</span>
            </button>
          </li>
        ))}
      </ol>
      <p className="border-t border-line px-4 py-2.5 text-[11px] leading-relaxed text-muted">
        {deck.source === "pptx"
          ? "From PowerPoint: text, speaker notes and pictures are used. For the exact look of each slide, upload it as PDF."
          : "From PDF: the AI looks at each whole slide, including charts and diagrams."}
      </p>
    </div>
  );

  return (
    <main className="flex h-dvh flex-col bg-[#f0eff5]">
      <header className="flex items-center gap-2 px-3 py-2.5 sm:px-4">
        <button type="button" onClick={() => { speech.stop(); onClose(); }} className="grid size-9 shrink-0 place-items-center rounded-full text-ink/75 hover:bg-white" aria-label="Back to your library" title="Your library">
          <ArrowLeft className="size-4" strokeWidth={1.75} />
        </button>
        <button
          type="button"
          onClick={toggleList}
          className={headerBtn(panel === "slides" || false)}
          aria-pressed={showList}
          title="Show or hide the slide list"
        >
          <LayoutList className="size-4" strokeWidth={1.75} aria-hidden />
          <span className="hidden sm:inline">Slides</span>
        </button>
        <div className="min-w-0 flex-1 px-1">
          <h1 className="truncate text-base font-semibold leading-tight tracking-tight sm:text-lg">{deck.title}</h1>
          <p className="truncate text-[11px] text-muted">
            Slide {slideIdx + 1} of {n} · {slide.title}
          </p>
        </div>
        <button
          type="button"
          onClick={() => toggleTranscript()}
          className={headerBtn(transcriptOpen)}
          aria-pressed={transcriptOpen}
          title="Full transcript, or a one-line caption under the slide"
        >
          <Captions className="size-4" strokeWidth={1.75} aria-hidden />
          <span className="hidden sm:inline">Transcript</span>
        </button>
        <button type="button" onClick={() => setPanel(panel === "ask" ? null : "ask")} className={headerBtn(panel === "ask")} aria-pressed={panel === "ask"}>
          <Sparkles className="size-4" strokeWidth={1.75} aria-hidden />
          <span className="hidden sm:inline">Ask</span>
        </button>
        <span className="mx-0.5 hidden h-5 w-px bg-black/10 sm:block" aria-hidden />
        <button
          type="button"
          onClick={focusSlide}
          disabled={focused}
          className={`${headerBtn(false)} disabled:opacity-40`}
          title="Hide panels: show only the slide"
        >
          <Scan className="size-4" strokeWidth={1.75} aria-hidden />
          <span className="hidden md:inline">Focus</span>
        </button>
        <button type="button" onClick={toggleFullscreen} className={headerBtn(false)} aria-label={fullscreen ? "Exit full screen" : "Full screen"} title={fullscreen ? "Exit full screen" : "Full screen"}>
          {fullscreen ? <Minimize2 className="size-4" strokeWidth={1.75} /> : <Maximize2 className="size-4" strokeWidth={1.75} />}
        </button>
      </header>

      <div className="relative flex min-h-0 flex-1">
        <aside
          className={`${panel === "slides" ? "fixed inset-0 z-40 bg-white" : "hidden"} lg:static lg:z-auto lg:w-64 lg:shrink-0 lg:bg-transparent lg:pl-3 ${
            showList ? "lg:block" : "lg:hidden"
          }`}
        >
          <div className="h-full lg:rounded-3xl lg:border lg:border-black/[0.05] lg:bg-white/80 lg:shadow-card">{slideList}</div>
        </aside>

        <section className="flex min-w-0 flex-1 flex-col gap-3 px-3 pb-3 sm:px-4">
          {resumeFrom !== null && speech.status !== "playing" && (
            <div className="flex items-center gap-3 rounded-2xl border border-[#cfe8da] bg-[#effaf3] px-3.5 py-2.5">
              <p className="min-w-0 flex-1 truncate text-xs font-medium text-[#1f6b47]">
                Continue where you stopped · slide {resumeFrom + 1}: {deck.slides[resumeFrom]?.title}
              </p>
              <button type="button" onClick={() => { setResumeFrom(null); startSlide(slideIdx); }} className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[#1f6b47] px-3.5 py-1.5 text-xs font-medium text-white">
                <Play className="size-3.5" fill="currentColor" strokeWidth={0} /> Continue
              </button>
              <button type="button" onClick={() => setResumeFrom(null)} className="grid size-7 shrink-0 place-items-center rounded-full text-[#1f6b47]/70 hover:bg-white" aria-label="Dismiss">
                <X className="size-3.5" strokeWidth={1.75} />
              </button>
            </div>
          )}

          {/* The slide */}
          <div className={`min-h-0 ${transcriptOpen ? "flex-[3]" : "flex-1"}`}>
            {deck.source === "pdf" ? (
              <PageView file={deck.file} page={slideIdx + 1} pageCount={n} onPage={(p) => goSlide(p - 1)} unitLabel="Slide" pageRead={done.has(slideIdx)} pointer={pointerBox} />
            ) : (
              <SlideCard
                slide={slide}
                number={slideIdx + 1}
                total={n}
                pointIds={pointIds}
                onPrev={() => goSlide(slideIdx - 1)}
                onNext={() => goSlide(slideIdx + 1)}
              />
            )}
          </div>

          {/* The teacher's explanation: a one-line caption, or the full transcript */}
          {!transcriptOpen && (
            <div className="flex items-center gap-3 rounded-2xl border border-black/[0.05] bg-white px-4 py-2.5 shadow-card">
              <GraduationCap className="size-4 shrink-0 text-[#4b3aa8]" strokeWidth={1.75} aria-hidden />
              {error ? (
                <p role="alert" className="min-w-0 flex-1 truncate text-sm text-[#8a3d12]">
                  {error}
                </p>
              ) : caption ? (
                <p className="min-w-0 flex-1 font-serif text-[15px] leading-snug text-ink/85 line-clamp-2" aria-live="polite">
                  {caption}
                </p>
              ) : (
                <p className="min-w-0 flex-1 text-sm text-muted">The teacher will look at this slide and explain it out loud.</p>
              )}
              {(loading || (speech.buffering && speech.status === "playing")) && (
                <LoaderCircle className="size-4 shrink-0 animate-spin text-muted" strokeWidth={2} aria-label="thinking" />
              )}
              {!script && !loading && !error && (
                <button type="button" onClick={() => startSlide(slideIdx)} className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[#4b3aa8] px-3.5 py-1.5 text-xs font-medium text-white">
                  <GraduationCap className="size-3.5" strokeWidth={1.75} aria-hidden /> Explain this slide
                </button>
              )}
              <button
                type="button"
                onClick={() => toggleTranscript(true)}
                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-line px-2.5 py-1 text-[11px] text-muted hover:text-ink"
                title="Show the full transcript and options"
              >
                <ChevronUp className="size-3.5" strokeWidth={1.75} aria-hidden /> Transcript
              </button>
            </div>
          )}
          {transcriptOpen && (
            <div className="flex min-h-[9rem] flex-[2] flex-col rounded-3xl border border-black/[0.05] bg-white shadow-card">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
                <p className="flex items-center gap-1.5 text-xs font-semibold text-[#4b3aa8]">
                  <GraduationCap className="size-4" strokeWidth={1.75} aria-hidden /> Teacher&apos;s explanation
                  {loading && <LoaderCircle className="size-3.5 animate-spin" strokeWidth={2} aria-label="thinking" />}
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  <div className="flex rounded-full border border-line bg-page/60 p-0.5">
                    {DEPTHS.map((d) => (
                      <button
                        key={d.id}
                        type="button"
                        onClick={() => {
                          setDepthState(d.id);
                          writeJson("reader:slide-depth", d.id);
                          speech.stop();
                        }}
                        aria-pressed={depth === d.id}
                        className={`rounded-full px-2.5 py-0.5 text-[11px] ${depth === d.id ? "bg-ink text-white" : "text-muted hover:text-ink"}`}
                      >
                        {d.label}
                      </button>
                    ))}
                  </div>
                  <label className="inline-flex items-center gap-1.5 rounded-full border border-line px-2.5 py-0.5 text-[11px] text-muted">
                    <input
                      type="checkbox"
                      checked={autoAdvance}
                      onChange={(e) => {
                        setAutoAdvance(e.target.checked);
                        writeJson("reader:slide-auto", e.target.checked);
                      }}
                      className="accent-[#4b3aa8]"
                    />
                    Next slide automatically
                  </label>
                  <button
                    type="button"
                    onClick={() => toggleTranscript(false)}
                    className="inline-flex items-center gap-1 rounded-full border border-line px-2.5 py-0.5 text-[11px] text-muted hover:text-ink"
                    title="Collapse to a one-line caption"
                  >
                    <ChevronDown className="size-3" strokeWidth={1.75} aria-hidden /> Collapse
                  </button>
                  {script && (
                    <button type="button" onClick={explainAgain} className="inline-flex items-center gap-1 rounded-full border border-line px-2.5 py-0.5 text-[11px] text-muted hover:text-ink" title="Write a new explanation">
                      <RotateCcw className="size-3" strokeWidth={1.75} aria-hidden /> Explain again
                    </button>
                  )}
                </div>
              </div>
              <div ref={transcript} className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
                {error ? (
                  <div role="alert" className="rounded-2xl border border-[#f1c9b0] bg-[#fdf1e9] px-3.5 py-2.5 text-sm text-[#8a3d12]">
                    {error}
                    {/key/i.test(error) && <span className="block pt-1 text-xs">Add a key under Ask → AI settings, then press Explain slide.</span>}
                  </div>
                ) : script ? (
                  <div className="book-text space-y-2 text-[15px] leading-relaxed" style={{ textAlign: "left" }}>
                    {(() => {
                      let k = 0;
                      return parsed.map((para, pi) => (
                        <p key={pi} style={{ textIndent: 0 }}>
                          {para.map((u) => {
                            const idx = k++;
                            return (
                              <span key={idx} data-u={idx} className="unit" onClick={() => (speech.status === "playing" ? speech.play(idx) : speech.seek(idx))}>
                                {u.text}
                              </span>
                            );
                          })}
                        </p>
                      ));
                    })()}
                  </div>
                ) : live ? (
                  <p className="stream-caret font-serif text-[15px] leading-relaxed text-ink/80">{live.replace(/\s*\[\d{1,2}\]\s*/g, " ")}</p>
                ) : loading ? (
                  <p className="text-sm text-muted">Looking at the slide and preparing the explanation…</p>
                ) : (
                  <div className="flex flex-col items-start gap-2">
                    <p className="text-sm text-muted">The teacher will look at this slide, understand it, and explain it out loud.</p>
                    <button type="button" onClick={() => startSlide(slideIdx)} className="inline-flex items-center gap-1.5 rounded-full bg-[#4b3aa8] px-4 py-2 text-sm font-medium text-white">
                      <GraduationCap className="size-4" strokeWidth={1.75} aria-hidden /> Explain this slide
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          <PlayerBar
            status={speech.status}
            buffering={speech.buffering || loading}
            supported={supported}
            unit={speech.index}
            unitCount={Math.max(units.length, 1)}
            chapterTitle={`Slide ${slideIdx + 1}: ${slide.title}`}
            chapterPercent={0}
            stepLabel="slide"
            hasPrevChapter={slideIdx > 0}
            hasNextChapter={slideIdx < n - 1}
            onToggle={togglePlay}
            onStop={() => {
              pendingPlay.current = null;
              speech.stop();
            }}
            onSkip={(d) => speech.seek(speech.index + d)}
            onChapter={(d) => goSlide(slideIdx + d)}
            onSeek={speech.seek}
            voice={{
              slidesMode: true,
              engine: voiceSettings.engine,
              style: "teacher",
              checkIns: "off",
              voices,
              voiceURI: voice?.voiceURI ?? "",
              rate: voiceSettings.rate,
              pitch: voiceSettings.pitch,
              openaiVoice: voiceSettings.openaiVoice,
              openaiModel: voiceSettings.openaiModel,
              openaiKey,
              onEngine: (engine) => updateVoice({ engine }),
              onStyle: () => {},
              onCheckIns: () => {},
              onVoice: (voiceURI) => updateVoice({ voiceURI }),
              onRate: (rate) => updateVoice({ rate }),
              onPitch: (pitch) => updateVoice({ pitch }),
              onOpenaiVoice: (openaiVoice) => updateVoice({ openaiVoice }),
              onOpenaiModel: (openaiModel) => updateVoice({ openaiModel: openaiModel || "gpt-4o-mini-tts" }),
              onOpenaiKey: setOpenaiKey,
              onPreview: () => speech.say("Hello class! Let's go through these slides together, one idea at a time."),
            }}
          />
        </section>

        <aside
          className={`${
            panel === "ask" ? "fixed inset-0 z-40 flex lg:static lg:z-auto" : "hidden"
          } flex-col bg-white lg:mb-3 lg:mr-3 lg:w-[24rem] lg:shrink-0 lg:overflow-hidden lg:rounded-3xl lg:border lg:border-black/[0.05] lg:shadow-card`}
        >
          <button type="button" onClick={() => setPanel(null)} className="absolute right-3 top-3 z-10 grid size-8 place-items-center rounded-full bg-page text-muted lg:hidden" aria-label="Close panel">
            <X className="size-4" strokeWidth={1.75} />
          </button>
          <div className="flex min-h-0 flex-1 flex-col">
            <AskPanel
              bookTitle={deck.title}
              chapterTitle={`Slide ${slideIdx + 1}: ${slide.title}`}
              getContext={deckOutline}
              passage={`${slideText(slide)}${script ? `\n\nTeacher's explanation so far: ${script}` : ""}`}
              providerId={providerId}
              model={model}
              apiKey={apiKey}
              onProviderChange={(id) => {
                const m = getProvider(id)!.defaultModel;
                setProviderId(id);
                setModel(m);
                setAiSettings({ provider: id, model: m });
              }}
              onModelChange={(m) => {
                setModel(m);
                setAiSettings({ provider: providerId, model: m });
              }}
              onApiKeyChange={setApiKey}
              onSpeak={speech.say}
              speakingText={speech.aside}
              onStopSpeaking={speech.stopAside}
              seed={null}
              quick={QUICK_SLIDE}
              subject="slide"
            />
          </div>
        </aside>
      </div>

      {toast && (
        <div role="status" className="fixed bottom-28 left-1/2 z-50 max-w-[90vw] -translate-x-1/2 rounded-full bg-ink px-4 py-2 text-xs text-white shadow-lg">
          {toast}
        </div>
      )}
    </main>
  );
}

/** A PowerPoint slide drawn from its text and pictures (16:9 card), with the teacher's pointer. */
function SlideCard({
  slide,
  number,
  total,
  pointIds,
  onPrev,
  onNext,
}: {
  slide: Slide;
  number: number;
  total: number;
  /** Parts being pointed at (1 = title, then bullets, then pictures, as in pptxSlideParts). */
  pointIds: number[] | null;
  onPrev: () => void;
  onNext: () => void;
}) {
  const urls = useMemo(() => (slide.images ?? []).map((b) => URL.createObjectURL(b)), [slide]);
  useEffect(() => () => urls.forEach((u) => URL.revokeObjectURL(u)), [urls]);
  const lines = slide.lines.slice(0, PPTX_VISIBLE_LINES);
  const twoCol = urls.length > 0 && lines.length > 0;

  // Measure where the pointed-at parts are drawn.
  const card = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = card.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const [box, setBox] = useState<Box | null>(null);
  useEffect(() => {
    const el = card.current;
    if (!el || !pointIds?.length || !size.w) {
      setBox(null);
      return;
    }
    const base = el.getBoundingClientRect();
    const rects = pointIds
      .map((id) => el.querySelector<HTMLElement>(`[data-part="${id}"]`)?.getBoundingClientRect())
      .filter((r): r is DOMRect => Boolean(r && r.width && r.height));
    if (!rects.length) {
      setBox(null);
      return;
    }
    setBox({
      x0: (Math.min(...rects.map((r) => r.left)) - base.left) / base.width,
      y0: (Math.min(...rects.map((r) => r.top)) - base.top) / base.height,
      x1: (Math.max(...rects.map((r) => r.right)) - base.left) / base.width,
      y1: (Math.max(...rects.map((r) => r.bottom)) - base.top) / base.height,
    });
  }, [pointIds, size, slide]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="grid min-h-0 flex-1 place-items-center" style={{ containerType: "size" }}>
        {/* The largest 16:9 card that fits the space. */}
        <div
          ref={card}
          className="relative flex aspect-video flex-col rounded-xl bg-white p-[4%] shadow-card"
          style={{ width: "min(100cqw, calc(100cqh * 16 / 9))", containerType: "inline-size" }}
        >
          <h2 data-part={1} className="self-start text-[clamp(1rem,3.6cqw,2.2rem)] font-semibold leading-tight tracking-tight">
            {slide.title}
          </h2>
          <div className={`mt-[2.5%] min-h-0 flex-1 gap-[3%] overflow-hidden ${twoCol ? "grid grid-cols-[1.2fr_1fr]" : "flex flex-col"}`}>
            {lines.length > 0 && (
              <ul className="min-h-0 space-y-[0.6em] overflow-hidden text-[clamp(0.7rem,1.9cqw,1.15rem)] leading-snug text-ink/85">
                {lines.map((l, i) => (
                  <li key={i} className="flex gap-2" style={{ paddingLeft: `${l.level * 1.4}em` }}>
                    <span className="mt-[0.55em] size-[0.35em] shrink-0 rounded-full bg-[#4b3aa8]" aria-hidden />
                    <span data-part={i + 2}>{l.text}</span>
                  </li>
                ))}
              </ul>
            )}
            {urls.length > 0 && (
              <div className={`grid min-h-0 gap-2 ${urls.length > 1 ? "grid-cols-2" : ""}`}>
                {urls.map((u, i) => (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img key={i} data-part={lines.length + 2 + i} src={u} alt="" className="h-full max-h-full w-full rounded-md object-contain" />
                ))}
              </div>
            )}
          </div>
          <SlidePointer box={box} width={size.w} height={size.h} />
        </div>
      </div>
      <div className="flex items-center justify-between gap-3 px-1 pt-2 text-xs text-muted">
        <button type="button" onClick={onPrev} disabled={number <= 1} className="rounded-full px-2.5 py-1.5 hover:bg-white hover:text-ink disabled:opacity-40">
          ‹ Previous
        </button>
        <span className="tabular-nums">
          Slide {number} of {total}
          {slide.notes && <span className="ml-1.5 rounded-full bg-[#efeafd] px-1.5 py-0.5 text-[10.5px] text-[#4b3aa8]">has speaker notes</span>}
        </span>
        <button type="button" onClick={onNext} disabled={number >= total} className="rounded-full px-2.5 py-1.5 hover:bg-white hover:text-ink disabled:opacity-40">
          Next ›
        </button>
      </div>
    </div>
  );
}
