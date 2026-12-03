import { describe, expect, it } from "vitest";

import type { Episode } from "../types/catalog";
import { groupEpisodesBySeason } from "../services/seriesService";
import {
  getPlayerShellClass,
  resolveViewSeason
} from "./playerHelpers";

describe("getPlayerShellClass", () => {
  it("mantém o cartão normal com borda, cantos e proporção 16:9", () => {
    const className = getPlayerShellClass(false, false);
    expect(className).toContain("rounded-xl");
    expect(className).toContain("aspect-video");
    expect(className).not.toContain("h-screen");
    expect(className).not.toContain("cursor-none");
  });

  it("em tela cheia ocupa a tela inteira sem cantos, borda nem proporção fixa", () => {
    const className = getPlayerShellClass(true, false);
    expect(className).toContain("h-screen");
    expect(className).toContain("w-screen");
    expect(className).not.toContain("rounded-xl");
    expect(className).not.toContain("border-white/10");
    expect(className).not.toContain("aspect-video");
    expect(className).not.toContain("mb-8");
  });

  it("adiciona cursor-none quando os controles estão ocultos, em qualquer modo", () => {
    expect(getPlayerShellClass(false, true)).toContain("cursor-none");
    expect(getPlayerShellClass(true, true)).toContain("cursor-none");
  });
});

describe("resolveViewSeason", () => {
  it("usa a temporada do episódio que está tocando por padrão", () => {
    expect(resolveViewSeason(undefined, 3, 1)).toBe(3);
  });

  it("prefere a temporada escolhida pelo usuário nas abas", () => {
    expect(resolveViewSeason(2, 3, 1)).toBe(2);
  });

  it("cai na primeira temporada quando não há episódio tocando", () => {
    expect(resolveViewSeason(undefined, undefined, 1)).toBe(1);
  });
});

describe("troca de temporada na lista de episódios", () => {
  const episodes: Episode[] = [
    { id: "s1e1", title: "Piloto", season: 1, episode: 1, durationSeconds: 1800, description: "" },
    { id: "s2e1", title: "Volta", season: 2, episode: 1, durationSeconds: 1800, description: "" },
    { id: "s2e2", title: "Segundo", season: 2, episode: 2, durationSeconds: 1800, description: "" }
  ];

  function episodesShownFor(viewSeason: number | undefined, playingSeason: number | undefined) {
    const groups = groupEpisodesBySeason(episodes);
    const season = resolveViewSeason(viewSeason, playingSeason, groups[0]?.season);
    return groups.find((group) => group.season === season)?.episodes.map((episode) => episode.id);
  }

  it("mostra a temporada do episódio em reprodução por padrão", () => {
    expect(episodesShownFor(undefined, 2)).toEqual(["s2e1", "s2e2"]);
  });

  it("mostra os episódios da temporada selecionada na aba", () => {
    expect(episodesShownFor(1, 2)).toEqual(["s1e1"]);
  });
});
