// Read-only render of a board (what replicator sees on screen).

import { useEffect, useMemo, useRef, useState } from "react";
import { Excalidraw, convertToExcalidrawElements } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { parse } from "./board/parse";
import { toSkeletons } from "./board/toExcalidraw";

export function Replica({ text, sketchy, refit }: { text: string; sketchy: boolean; refit: number }) {
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const skeletons = useMemo(() => toSkeletons(parse(text), { sketchy }).skeletons, [text, sketchy]);
  const [fonts, setFonts] = useState(0);
  useEffect(() => {
    const bump = () => setFonts((n) => n + 1);  // re-measure text once Excalidraw's fonts are in
    document.fonts.addEventListener("loadingdone", bump);
    return () => document.fonts.removeEventListener("loadingdone", bump);
  }, []);
  const lastFit = useRef(-1);
  useEffect(() => {
    if (!api) return;
    try {
      const elements = convertToExcalidrawElements(skeletons, { regenerateIds: false });
      api.updateScene({ elements });
      if (lastFit.current !== refit) {
        api.scrollToContent(elements, { fitToContent: true });
        lastFit.current = refit;
      }
    } catch (e) {
      console.error(e);
    }
  }, [api, skeletons, fonts, refit]);
  useEffect(() => {
    const el = box.current;
    if (!el || !api) return;
    const ro = new ResizeObserver(() => api.scrollToContent(undefined, { fitToContent: true }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [api]);
  return (
    <div className="fill" ref={box}>
      <Excalidraw excalidrawAPI={setApi} viewModeEnabled />
    </div>
  );
}
