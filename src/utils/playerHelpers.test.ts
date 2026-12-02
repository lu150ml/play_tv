import { describe, expect, it } from "vitest";

import type { Episode } from "../types/catalog";
import { groupEpisodesBySeason } from "../services/seriesService";
import {
  getPlayerShellClass,
  getSeekHover,
  getSeekPreviewSrc,
  resolveViewSeason
} from "./playerHelpers";

describe("getSeekHover", () => {
  it("converte a posição do ponteiro em fração e tempo do vídeo", () => {
    expect(getSeekHover(150, 100, 200, 1000)).toEqual({ ratio: 0.25, time: 250 });
  });

  it("limita a fração entre 0 e 1 quando o ponteiro sai da barra", () => {
    expect(getSeekHover(50, 100, 200, 1000)).toEqual({ ratio: 0, time: 0 });
    expect(getSeekHover(400, 100, 200, 1000)).toEqual({ ratio: 1, time: 1000 });
  });

  it("retorna undefined sem duração ou largura válidas", () => {
    expect(getSeekHover(150, 100, 0, 1000)).toBeUndefined();
    expect(getSeekHover(150, 100, 200, 0)).toBeUndefined();
    expect(getSeekHover(Number.NaN, 100, 200, 1000)).toBeUndefined();
  });
});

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

describe("getSeekPreviewSrc", () => {
  const remote = "https://provider.example.test/movie/123.mp4";

  it("usa o stream remoto original (sem HLS) como fonte da miniatura", () => {
    expect(getSeekPreviewSrc({ streamUrl: remote, usesCompatibilityMode: false, isDownloaded: false })).toBe(remote);
  });

  it("nao gera miniatura para HLS (.m3u8), com ou sem query string", () => {
    expect(getSeekPreviewSrc({ streamUrl: "https://x.test/a.m3u8", usesCompatibilityMode: false, isDownloaded: false })).toBeUndefined();
    expect(getSeekPreviewSrc({ streamUrl: "https://x.test/a.M3U8?token=1", usesCompatibilityMode: false, isDownloaded: false })).toBeUndefined();
  });

  it("nao gera miniatura no modo compativel (transcode), mesmo com URL remota", () => {
    expect(getSeekPreviewSrc({ streamUrl: remote, usesCompatibilityMode: true, isDownloaded: false })).toBeUndefined();
  });

  it("nao gera miniatura para arquivo baixado ou transcode local", () => {
    expect(getSeekPreviewSrc({ streamUrl: remote, usesCompatibilityMode: false, isDownloaded: true })).toBeUndefined();
    expect(getSeekPreviewSrc({ streamUrl: "/media/transcode/abc/index.m3u8", usesCompatibilityMode: false, isDownloaded: false })).toBeUndefined();
  });

  it("nao gera miniatura sem stream", () => {
    expect(getSeekPreviewSrc({ streamUrl: undefined, usesCompatibilityMode: false, isDownloaded: false })).toBeUndefined();
  });
});
