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
