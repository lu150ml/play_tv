export interface SeekHover {
  ratio: number;
  time: number;
}

/**
 * Converte a posição do ponteiro na barra de progresso em uma fração (0..1) e um tempo do vídeo.
 * Retorna undefined quando não há duração ou largura válidas.
 */
export function getSeekHover(
  clientX: number,
  barLeft: number,
  barWidth: number,
  durationSeconds: number
): SeekHover | undefined {
  if (barWidth <= 0 || durationSeconds <= 0 || !Number.isFinite(clientX)) {
    return undefined;
  }

  const ratio = Math.min(1, Math.max(0, (clientX - barLeft) / barWidth));
  return { ratio, time: ratio * durationSeconds };
}

/** Classe do contêiner do player: layout fixo em tela cheia, ou o cartão normal com borda e cantos. */
export function getPlayerShellClass(isFullscreen: boolean, hideCursor: boolean): string {
  const base = isFullscreen
    ? "relative h-screen w-screen overflow-hidden bg-black"
    : "relative mb-8 aspect-video min-h-72 overflow-hidden rounded-xl border border-white/10 bg-black shadow-2xl";
  return hideCursor ? `${base} cursor-none` : base;
}

/** Temporada exibida na lista: a escolhida pelo usuário, senão a do episódio que está tocando, senão a primeira. */
export function resolveViewSeason(
  viewSeason: number | undefined,
  playingSeason: number | undefined,
  firstSeason: number | undefined
): number | undefined {
  return viewSeason ?? playingSeason ?? firstSeason;
}

/**
 * URL da miniatura ao passar o mouse na barra. So existe para stream remoto original sem HLS:
 * o <video> da miniatura nao toca HLS, arquivo baixado local nem o transcode do modo compativel.
 */
export function getSeekPreviewSrc(options: {
  streamUrl: string | undefined;
  usesCompatibilityMode: boolean;
  isDownloaded: boolean;
}): string | undefined {
  const { streamUrl, usesCompatibilityMode, isDownloaded } = options;
  if (!streamUrl || usesCompatibilityMode || isDownloaded) return undefined;
  if (!/^https?:\/\//i.test(streamUrl)) return undefined;
  if (/\.m3u8(?:$|\?)/i.test(streamUrl)) return undefined;
  return streamUrl;
}
