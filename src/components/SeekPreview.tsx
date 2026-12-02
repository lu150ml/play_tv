import { useEffect, useRef } from "react";

import { formatPlaybackTime } from "../utils/format";

const SEEK_THROTTLE_MS = 150;

interface SeekPreviewProps {
  src: string;
  time: number;
}

/**
 * Miniatura do quadro em uma posição do vídeo. Usa um <video> próprio (sem canvas),
 * então não há problema de CORS. Pedidos de seek são limitados e só o mais recente vale.
 */
export function SeekPreview({ src, time }: SeekPreviewProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pendingTimeRef = useRef<number | undefined>(time);
  const busyRef = useRef(false);
  const lastSeekAtRef = useRef(0);
  const timerRef = useRef<number | undefined>(undefined);

  function seekToPending() {
    const video = videoRef.current;
    const target = pendingTimeRef.current;
    if (!video || target === undefined || busyRef.current) return;

    pendingTimeRef.current = undefined;
    busyRef.current = true;
    lastSeekAtRef.current = Date.now();
    video.currentTime = target;
  }

  useEffect(() => {
    pendingTimeRef.current = time;
    if (busyRef.current || timerRef.current !== undefined) return;

    const wait = Math.max(0, SEEK_THROTTLE_MS - (Date.now() - lastSeekAtRef.current));
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined;
      seekToPending();
    }, wait);
  }, [time]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <video
      ref={videoRef}
      src={src}
      muted
      playsInline
      preload="metadata"
      disablePictureInPicture
      tabIndex={-1}
      aria-hidden="true"
      onLoadedMetadata={seekToPending}
      onSeeked={() => {
        busyRef.current = false;
        seekToPending();
      }}
      className="pointer-events-none h-[90px] w-[160px] rounded-md border border-white/20 bg-black object-cover shadow-2xl"
    />
  );
}

export function SeekTimePill({ seconds }: { seconds: number }) {
  return (
    <span className="mt-1 rounded bg-black/80 px-2 py-0.5 font-mono text-xs text-on-surface">
      {formatPlaybackTime(seconds)}
    </span>
  );
}
