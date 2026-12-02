import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { PlayerControls } from "./PlayerControls";

function renderControls(onVolumeChange = vi.fn(), onToggleMute = vi.fn()) {
  render(
    <PlayerControls
      isPlaying={false}
      isVisible
      positionSeconds={10}
      durationSeconds={100}
      volume={0.75}
      muted={false}
      onTogglePlay={vi.fn()}
      onSeek={vi.fn()}
      onFullscreen={vi.fn()}
      onVolumeChange={onVolumeChange}
      onToggleMute={onToggleMute}
    />
  );
  return { onVolumeChange, onToggleMute };
}

describe("PlayerControls volume", () => {
  it("changes volume through the range control", () => {
    const { onVolumeChange } = renderControls();
    fireEvent.change(screen.getByRole("slider", { name: "Volume" }), {
      target: { value: "0.35" }
    });
    expect(onVolumeChange).toHaveBeenCalledWith(0.35);
  });

  it("toggles mute through the audio button", () => {
    const { onToggleMute } = renderControls();
    fireEvent.click(screen.getByRole("button", { name: "Silenciar" }));
    expect(onToggleMute).toHaveBeenCalledOnce();
  });
});

function renderSeekControls(props: Partial<Parameters<typeof PlayerControls>[0]> = {}) {
  return render(
    <PlayerControls
      isPlaying={false}
      isVisible
      positionSeconds={0}
      durationSeconds={1000}
      volume={1}
      muted={false}
      onTogglePlay={() => undefined}
      onSeek={() => undefined}
      onFullscreen={() => undefined}
      onVolumeChange={() => undefined}
      onToggleMute={() => undefined}
      {...props}
    />
  );
}

function getSeekBarWrapper(container: HTMLElement) {
  const input = container.querySelector('input[type="range"][aria-label="Seek"]') as HTMLElement;
  return input.parentElement as HTMLElement;
}

function hoverAt(bar: HTMLElement, clientX: number) {
  fireEvent.pointerMove(bar, { clientX });
}

describe("PlayerControls seek preview", () => {
  beforeAll(() => {
    // jsdom nao implementa PointerEvent; MouseEvent carrega clientX para o React.
    if (!("PointerEvent" in window)) {
      Object.defineProperty(window, "PointerEvent", { value: MouseEvent, configurable: true });
    }
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function mockBarRect() {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      left: 100,
      width: 200,
      top: 0,
      right: 300,
      bottom: 10,
      height: 10,
      x: 100,
      y: 0,
      toJSON: () => undefined
    });
  }

  it("mostra o tempo sob o cursor e acompanha o mouse", () => {
    mockBarRect();
    const { container, getByTestId } = renderSeekControls({
      previewSrc: "https://example.test/movie.mp4"
    });
    const bar = getSeekBarWrapper(container);

    hoverAt(bar, 200); // 50% da barra -> 500s
    expect(within(getByTestId("seek-hover-preview")).getByText("08:20")).toBeTruthy();

    hoverAt(bar, 300); // 100% -> 1000s
    expect(within(getByTestId("seek-hover-preview")).getByText("16:40")).toBeTruthy();
  });

  it("mostra a miniatura em video so quando previewSrc e informado", () => {
    mockBarRect();
    const withPreview = renderSeekControls({ previewSrc: "https://example.test/movie.mp4" });
    hoverAt(getSeekBarWrapper(withPreview.container), 200);
    const video = withPreview.container.querySelector("video");
    expect(video).not.toBeNull();
    expect(video?.getAttribute("src")).toBe("https://example.test/movie.mp4");
    withPreview.unmount();

    const withoutPreview = renderSeekControls();
    hoverAt(getSeekBarWrapper(withoutPreview.container), 200);
    expect(withoutPreview.queryByTestId("seek-hover-preview")).not.toBeNull();
    expect(withoutPreview.container.querySelector("video")).toBeNull();
  });

  it("nao mostra nada ao passar o mouse em conteudo ao vivo", () => {
    mockBarRect();
    const { container, queryByTestId } = renderSeekControls({
      isLive: true,
      previewSrc: "https://example.test/live.ts"
    });
    hoverAt(getSeekBarWrapper(container), 200);
    expect(queryByTestId("seek-hover-preview")).toBeNull();
    expect(container.querySelector("video")).toBeNull();
  });

  it("esconde o tooltip ao sair da barra", () => {
    mockBarRect();
    const { container, queryByTestId } = renderSeekControls();
    const bar = getSeekBarWrapper(container);
    hoverAt(bar, 200);
    expect(queryByTestId("seek-hover-preview")).not.toBeNull();
    fireEvent.pointerLeave(bar);
    expect(queryByTestId("seek-hover-preview")).toBeNull();
  });
});
