import type Hls from "hls.js";
import { ArrowLeft, Download, Heart, Pause, RotateCcw, SkipForward } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Navigate, useNavigate, useParams } from "react-router-dom";

import { CatalogRail } from "../components/CatalogRail";
import { PlayerControls } from "../components/PlayerControls";
import { SecureImage } from "../components/SecureImage";
import { usePlayerKeyboard } from "../hooks/usePlayerKeyboard";
import { useSecureImageUrl } from "../hooks/useSecureImageUrl";
import { getBufferedAheadSeconds, hasEnoughStartupBuffer } from "../services/bufferService";
import { getContentById } from "../services/catalogService";
import {
  getProgressRatio,
  getRemainingSeconds,
  isCorruptedPlaybackProgress,
  isTrustedOnDemandDuration,
  normalizePlaybackState
} from "../services/playbackService";
import {
  getNextEpisode,
  groupEpisodesBySeason,
  invalidateSeriesDetails,
  isSeries,
  loadSeriesArtwork,
  loadSeriesEpisodes
} from "../services/seriesService";
import { getSubtitleTrackUrl, searchSubtitles } from "../services/subtitleService";
import {
  formatResolution,
  getChannelStreamCandidates,
  getOnDemandStreamCandidates,
  isTwentyFourHourChannel
} from "../services/streamService";
import { getDesktopBridge, getDownloadedMediaUrl } from "../services/desktopService";
import { clearEpisodeFailure, getEpisodeFailure, recordEpisodeFailure } from "../services/episodeAvailabilityService";
import { useDownloadState } from "../hooks/useDesktopState";
import { getServerAccountKey, useLibraryStore } from "../stores/libraryStore";
import type { Episode, SubtitleResult } from "../types/catalog";
import { formatDuration, formatRemainingTime } from "../utils/format";
import { getPlayerShellClass, getSeekPreviewSrc, resolveViewSeason } from "../utils/playerHelpers";

// Janela final do episódio em que o aviso de "Próximo episódio" aparece.
const NEXT_EPISODE_PROMPT_SECONDS = 40;

// Heurística fixa de "Pular abertura": enquanto a posição estiver antes deste
// ponto, oferecemos o salto direto para cá (fim aproximado da abertura ~30s).
const INTRO_SKIP_TO_SECONDS = 30;

// Canais já tinham um limite curto para não ficarem presos em uma tentativa
// nativa ruim. Filmes e episódios também precisam de um limite, mas um pouco
// maior para não punir MP4s legítimos que demoram alguns segundos para abrir.
const LIVE_NATIVE_STARTUP_TIMEOUT_MS = 5_000;
const VOD_NATIVE_STARTUP_TIMEOUT_MS = 8_000;
// Em conexoes lentas o MP4 ainda esta baixando o indice (moov pode ter varios MB)
// quando os 8s acabam. Enquanto chegarem bytes, o prazo e renovado ate este teto.
const VOD_NATIVE_STARTUP_MAX_MS = 60_000;

export function PlayerPage() {
  const { contentId, episodeId, seriesId } = useParams();
  const navigate = useNavigate();
  const catalog = useLibraryStore((state) => state.catalog);
  const connection = useLibraryStore((state) => state.connection);
  const routeContentId = seriesId ?? contentId;
  const item = routeContentId ? getContentById(routeContentId, catalog) : undefined;
  const series = isSeries(item) ? item : undefined;
  const playback = useLibraryStore((state) => state.playback);
  const storeProgress = useLibraryStore((state) => state.saveProgress);
  const removeProgress = useLibraryStore((state) => state.removeProgress);
  const markWatched = useLibraryStore((state) => state.markWatched);
  const activeProfileId = useLibraryStore((state) => state.activeProfileId);
  const cacheSeriesEpisodes = useLibraryStore((state) => state.setSeriesEpisodes);
  const cacheSeriesArtwork = useLibraryStore((state) => state.setSeriesArtwork);
  const setChannelHealth = useLibraryStore((state) => state.setChannelHealth);
  const downloads = useDownloadState();
  const toggleFavorite = useLibraryStore((state) => state.toggleFavorite);
  const isFavorite = useLibraryStore((state) =>
    routeContentId ? state.isFavorite(routeContentId) : false
  );
  const [isPlaying, setIsPlaying] = useState(false);
  const [volume, setVolume] = useState(() => {
    const saved = Number(localStorage.getItem("server-xtreme-volume") ?? 1);
    return Number.isFinite(saved) ? Math.min(Math.max(saved, 0), 1) : 1;
  });
  const [muted, setMuted] = useState(false);
  const [autoplayMuted, setAutoplayMuted] = useState(false);
  const [audioActivationRequired, setAudioActivationRequired] = useState<"activate" | "continue" | undefined>();
  const [mediaDuration, setMediaDuration] = useState<number | undefined>();
  const [mediaError, setMediaError] = useState<string | undefined>();
  const [areControlsVisible, setAreControlsVisible] = useState(true);
  const [episodeError, setEpisodeError] = useState<string | undefined>();
  const [episodeUnavailableReason, setEpisodeUnavailableReason] = useState<string | undefined>();
  const [episodeLoadAttempt, setEpisodeLoadAttempt] = useState(0);
  const [lastInteractionAt, setLastInteractionAt] = useState(Date.now());
  const [isBuffering, setIsBuffering] = useState(false);
  const [bufferedAheadSeconds, setBufferedAheadSeconds] = useState(0);
  const [isLoadingEpisodes, setIsLoadingEpisodes] = useState(false);
  const [seriesEpisodes, setSeriesEpisodes] = useState<Episode[]>([]);
  const [selectedEpisodeId, setSelectedEpisodeId] = useState<string | undefined>();
  const [isSubtitlePickerOpen, setIsSubtitlePickerOpen] = useState(false);
  const [subtitles, setSubtitles] = useState<SubtitleResult[]>([]);
  const [isLoadingSubtitles, setIsLoadingSubtitles] = useState(false);
  const [subtitleError, setSubtitleError] = useState<string | undefined>();
  const [subtitleUrl, setSubtitleUrl] = useState<string | undefined>();
  const [activeSubtitleId, setActiveSubtitleId] = useState<string | undefined>();
  const [streamAttempt, setStreamAttempt] = useState(0);
  const [activeResolution, setActiveResolution] = useState<string | undefined>();
  const [downloadActionError, setDownloadActionError] = useState<string | undefined>();
  const [transcodeSession, setTranscodeSession] = useState<{ id: string; url: string; ready: boolean } | undefined>();
  const [isPreparingCompatibleFormat, setIsPreparingCompatibleFormat] = useState(false);
  const [compatibilityStage, setCompatibilityStage] = useState<"checking-source" | "transcoding" | undefined>();
  const [playbackMode, setPlaybackMode] = useState<"native" | "fallback" | "transcoding">("native");
  const [isReleasingPrevious, setIsReleasingPrevious] = useState(Boolean(getDesktopBridge()?.media));
  const [showReleasingPrevious, setShowReleasingPrevious] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [viewSeason, setViewSeason] = useState<number | undefined>();
  const securePosterUrl = useSecureImageUrl(item?.imageUrl);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const playerShellRef = useRef<HTMLElement | null>(null);
  const hlsRef = useRef<Hls | undefined>(undefined);
  const bufferRecoveryTimeoutRef = useRef<number | undefined>(undefined);
  const bufferIndicatorTimeoutRef = useRef<number | undefined>(undefined);
  const networkRetryRef = useRef(0);
  const mediaRetryRef = useRef(0);
  const playbackIntentRef = useRef(isPlaying);
  const mediaErrorRef = useRef(mediaError);
  const lastSavedSecondRef = useRef(-1);
  const lastProgressWriteAtRef = useRef(0);
  const activePlaybackSessionRef = useRef("");
  const isSwitchingSourceRef = useRef(false);
  const pendingResumeRef = useRef<{ key: string; positionSeconds: number } | undefined>(undefined);
  const resumeRestoreKeyRef = useRef<string | undefined>(undefined);
  const startCompatibilityTranscodeRef = useRef<() => Promise<void>>(async () => {});
  const handleStreamFailureRef = useRef<() => void>(() => {});
  const compatibilityRequestRef = useRef(false);
  // Depois que o modo compativel falha, nao tenta de novo sozinho: sem isso o player
  // voltava ao stream nativo, falhava e reiniciava o transcode em loop infinito.
  const compatibilityFailedRef = useRef(false);
  const compatibilitySessionIdRef = useRef<string | undefined>(undefined);
  const transcodeSessionRef = useRef<{ id: string; url: string; ready: boolean } | undefined>(undefined);
  const hasActivatedAudioRef = useRef(false);
  const connectionKey = connection ? getServerAccountKey(connection) : "";
  const seriesProviderId = series?.providerId;
  const seriesSource = series?.source;
  const selectedEpisode = useMemo(
    () => seriesEpisodes.find((episode) => episode.id === (episodeId ?? selectedEpisodeId)),
    [episodeId, selectedEpisodeId, seriesEpisodes]
  );
  const originalStreamUrl = selectedEpisode?.streamUrl ?? item?.streamUrl;
  const streamCandidates = useMemo(
    () => item?.type === "channel"
      ? item.streamCandidates?.length
        ? item.streamCandidates
        : getChannelStreamCandidates(originalStreamUrl, {
            preferTransportStream: isTwentyFourHourChannel(item.title, item.categories)
          })
      : selectedEpisode?.streamCandidates?.length
        ? selectedEpisode.streamCandidates
        : getOnDemandStreamCandidates(originalStreamUrl),
    [item?.categories, item?.streamCandidates, item?.title, item?.type, originalStreamUrl, selectedEpisode?.streamCandidates]
  );
  const completedDownload = downloads.jobs.find((job) => job.contentId === (selectedEpisode?.id ?? item?.id) && job.status === "completed");
  // Enquanto o modo compativel prepara a fonte, o <video> nativo fica desligado para
  // nao disputar banda/conexao com o preflight e o ffmpeg.
  const isCompatibilityPending = isPreparingCompatibleFormat || (transcodeSession !== undefined && !transcodeSession.ready);
  const activeStreamUrl = isReleasingPrevious || episodeUnavailableReason || isCompatibilityPending
    ? undefined
    : transcodeSession?.ready
      ? transcodeSession.url
      : completedDownload ? getDownloadedMediaUrl(completedDownload.id) : streamCandidates[Math.min(streamAttempt, streamCandidates.length - 1)];
  const declaredDurationSeconds = selectedEpisode?.durationSeconds ?? item?.durationSeconds ?? 0;
  // Para filmes e episodios, a duracao do catalogo e mais confiavel que uma
  // playlist HLS parcial. TV ao vivo continua usando a duracao exposta pelo player.
  const durationSeconds =
    item?.type === "channel"
      ? mediaDuration ?? declaredDurationSeconds
      : declaredDurationSeconds || mediaDuration || 0;
  const activePlaybackId = selectedEpisode?.id ?? contentId;
  const activePlayback = activePlaybackId ? playback[activePlaybackId] : undefined;
  const playbackSessionKey = [
    connectionKey || "local",
    activeProfileId ?? "profile",
    activePlaybackId ?? "none",
    activeStreamUrl ?? "none"
  ].join("|");
  const [positionSeconds, setPositionSeconds] = useState(0);
  const canSeek = durationSeconds > 0;
  const remainingLabel = formatRemainingTime(
    getRemainingSeconds(
      durationSeconds > 0
        ? {
            contentId: activePlaybackId ?? "active",
            positionSeconds,
            durationSeconds,
            updatedAt: new Date().toISOString()
          }
        : undefined
    )
  );
  const nextEpisode = getNextEpisode(seriesEpisodes, selectedEpisode?.id);
  const seasonGroups = useMemo(() => groupEpisodesBySeason(seriesEpisodes), [seriesEpisodes]);
  const activeViewSeason = resolveViewSeason(
    viewSeason,
    selectedEpisode?.season,
    seasonGroups[0]?.season
  );
  const viewedEpisodes =
    seasonGroups.find((group) => group.season === activeViewSeason)?.episodes ?? [];
  // Miniatura da barra de progresso: so para stream remoto original, sem modo compativel nem download.
  const seekPreviewSrc = getSeekPreviewSrc({
    streamUrl: activeStreamUrl,
    usesCompatibilityMode: Boolean(transcodeSession) || playbackMode === "transcoding",
    isDownloaded: Boolean(completedDownload)
  });
  const minimumStartupBufferSeconds = item?.type === "channel" ? 3 : 5;
  const shouldShowControls = !isPlaying || Boolean(mediaError) || areControlsVisible;
  // handleSeek e o ajuste de volume ficam depois dos returns antecipados; o hook os chama por refs.
  const seekHandlerRef = useRef<(positionSeconds: number) => void>(() => undefined);
  const volumeHandlerRef = useRef<(volume: number) => void>(() => undefined);
  const fullscreenHandlerRef = useRef<() => void>(() => undefined);
  const muteHandlerRef = useRef<() => void>(() => undefined);
  const keyboardNotice = usePlayerKeyboard({
    videoRef,
    enabled: Boolean(activeStreamUrl) && !isSubtitlePickerOpen,
    canSeek,
    durationSeconds,
    volume: muted || autoplayMuted ? 0 : volume,
    onSeek: (nextPosition) => seekHandlerRef.current(nextPosition),
    muted: muted || autoplayMuted || volume === 0,
    onVolumeChange: (nextVolume) => volumeHandlerRef.current(nextVolume),
    onToggleFullscreen: () => fullscreenHandlerRef.current(),
    onToggleMute: () => muteHandlerRef.current(),
    onTogglePlay: () => setIsPlaying((current) => !current),
    onActivity: () => {
      setAreControlsVisible(true);
      setLastInteractionAt(Date.now());
    }
  });
  const remainingSeconds =
    durationSeconds > 0 ? Math.max(durationSeconds - positionSeconds, 0) : undefined;
  const shouldPromptNextEpisode =
    Boolean(nextEpisode) &&
    remainingSeconds !== undefined &&
    remainingSeconds > 0 &&
    remainingSeconds <= NEXT_EPISODE_PROMPT_SECONDS;
  const shouldOfferSkipIntro =
    Boolean(activeStreamUrl) &&
    Boolean(selectedEpisode) &&
    durationSeconds > INTRO_SKIP_TO_SECONDS &&
    positionSeconds < INTRO_SKIP_TO_SECONDS;

  const focusPlayer = useCallback(() => {
    const playerShell = playerShellRef.current;
    if (!playerShell) {
      return;
    }

    playerShell.scrollIntoView({ block: "start", behavior: "smooth" });
    playerShell.focus({ preventScroll: true });
  }, []);

  const shouldAutoFocusPlayer = Boolean(item);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.volume = volume;
    video.muted = muted || autoplayMuted || volume === 0;
  }, [activeStreamUrl, autoplayMuted, muted, volume]);

  useEffect(() => {
    setAutoplayMuted(false);
    setAudioActivationRequired(undefined);
  }, [activePlaybackId]);

  useEffect(() => {
    if (!activeStreamUrl) {
      return;
    }

    setIsPlaying(true);
  }, [activePlaybackId, activeStreamUrl, item?.type]);

  useEffect(() => {
    if (!shouldAutoFocusPlayer || isReleasingPrevious) {
      return;
    }

    if (!activeStreamUrl && !isPreparingCompatibleFormat && !mediaError && !episodeUnavailableReason) {
      return;
    }

    let frameId = 0;
    const focusTimer = window.setTimeout(() => {
      frameId = window.requestAnimationFrame(() => {
        frameId = window.requestAnimationFrame(() => {
          focusPlayer();
        });
      });
    }, 0);

    return () => {
      window.clearTimeout(focusTimer);
      if (frameId) window.cancelAnimationFrame(frameId);
    };
  }, [
    activeStreamUrl,
    episodeUnavailableReason,
    focusPlayer,
    isPreparingCompatibleFormat,
    isReleasingPrevious,
    mediaError,
    shouldAutoFocusPlayer
  ]);

  // Ao trocar de episódio (inclusive "próximo"), a lista volta para a temporada que está tocando.
  useEffect(() => {
    setViewSeason(selectedEpisode?.season);
  }, [selectedEpisode?.id, selectedEpisode?.season]);

  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(document.fullscreenElement === playerShellRef.current);
    };
    document.addEventListener("fullscreenchange", handleFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", handleFullscreenChange);
  }, []);

  const clearBufferRecovery = useCallback(() => {
    if (bufferRecoveryTimeoutRef.current === undefined) {
      return;
    }

    window.clearTimeout(bufferRecoveryTimeoutRef.current);
    bufferRecoveryTimeoutRef.current = undefined;
  }, []);

  const scheduleBufferRecovery = useCallback(() => {
    clearBufferRecovery();

    if (!playbackIntentRef.current) {
      return;
    }

    bufferRecoveryTimeoutRef.current = window.setTimeout(() => {
      const video = videoRef.current;

      if (!video || !playbackIntentRef.current || mediaErrorRef.current || video.paused) {
        return;
      }

      if (video.readyState >= 3) {
        return;
      }

      if (hlsRef.current) {
        // startLoad() reativa o download de fragmentos após um stall de rede.
        // NÃO chamar recoverMediaError() aqui — esse método reinicializa o
        // decoder de mídia e só deve ser usado em erros fatais de MEDIA_ERROR,
        // não em stalls normais de buffer (causa o engasgo/flash na imagem).
        hlsRef.current.startLoad(video.currentTime);
        return;
      }

      // Para streams nativos (MP4/MKV), NÃO chamar video.load() — isso reseta
      // o vídeo para o início. Basta tentar retomar o play; o browser já está
      // fazendo a range request para a posição atual e vai continuar sozinho.
      void video.play().catch(() => {
        setIsPlaying(false);
      });
    }, 6000);
  }, [clearBufferRecovery]);

  // Revoga o Blob URL da legenda anterior para não vazar memória.
  useEffect(() => {
    return () => {
      if (subtitleUrl) {
        URL.revokeObjectURL(subtitleUrl);
      }
    };
  }, [subtitleUrl]);

  // Ativa a faixa de legenda assim que o <track> é anexado ao vídeo.
  useEffect(() => {
    const video = videoRef.current;

    if (!video || !subtitleUrl) {
      return;
    }

    const tracks = video.textTracks;
    if (tracks.length > 0) {
      tracks[0].mode = "showing";
    }
  }, [subtitleUrl]);

  const related = useMemo(
    () =>
      item
        ? catalog
            .filter((candidate) => candidate.id !== item.id)
            .filter((candidate) => candidate.genres.some((genre) => item.genres.includes(genre)))
            .slice(0, 5)
        : [],
    [catalog, item]
  );

  useEffect(() => {
    let isCancelled = false;

    if (!seriesId) {
      setSeriesEpisodes([]);
      setSelectedEpisodeId(undefined);
      setEpisodeError(undefined);
      return undefined;
    }

    const currentItem = getContentById(seriesId, useLibraryStore.getState().catalog);
    const currentSeries = isSeries(currentItem) ? currentItem : undefined;
    if (!currentSeries) return undefined;

    const applyEpisodes = (episodes: Episode[]) => {
      setSeriesEpisodes(episodes);
      setSelectedEpisodeId(episodeId ?? episodes[0]?.id);
    };

    if (!seriesProviderId || seriesSource !== "xtream") {
      applyEpisodes(currentSeries.episodes);
      setIsLoadingEpisodes(false);
      setEpisodeError(undefined);
      return undefined;
    }

    if (currentSeries.episodes.length > 0 && episodeLoadAttempt === 0) {
      applyEpisodes(currentSeries.episodes);
      setIsLoadingEpisodes(false);
      setEpisodeError(undefined);
      if (!currentSeries.imageUrl) {
        void loadSeriesArtwork(currentSeries, connection)
          .then((imageUrl) => { if (!isCancelled && imageUrl) cacheSeriesArtwork(currentSeries.id, imageUrl); })
          .catch(() => {});
      }
      return () => { isCancelled = true; };
    }

    setIsLoadingEpisodes(true);
    setEpisodeError(undefined);
    if (!currentSeries.imageUrl) {
      void loadSeriesArtwork(currentSeries, connection)
        .then((imageUrl) => { if (!isCancelled && imageUrl) cacheSeriesArtwork(currentSeries.id, imageUrl); })
        .catch(() => {});
    }

    void loadSeriesEpisodes(currentSeries, connection)
      .then((episodes) => {
        if (isCancelled) {
          return;
        }

        applyEpisodes(episodes);
        cacheSeriesEpisodes(currentSeries.id, episodes);
        setEpisodeLoadAttempt(0);

        if (episodes.length === 0) {
          setEpisodeError("O servidor retornou a serie, mas nao retornou episodios.");
        }
      })
      .catch((error) => {
        if (isCancelled) {
          return;
        }

        setEpisodeError(
          error instanceof Error ? error.message : "Nao foi possivel carregar os episodios."
        );
      })
      .finally(() => {
        if (!isCancelled) {
          setIsLoadingEpisodes(false);
        }
      });

    return () => {
      isCancelled = true;
    };
  }, [cacheSeriesArtwork, cacheSeriesEpisodes, connection, connectionKey, episodeId, episodeLoadAttempt, seriesId, seriesProviderId, seriesSource]);

  useEffect(() => {
    let cancelled = false;
    const bridge = getDesktopBridge();
    setStreamAttempt(0);
    setActiveResolution(undefined);
    setPlaybackMode("native");
    setMediaError(undefined);
    const current = transcodeSessionRef.current;
    if (current) void getDesktopBridge()?.media.stopTranscode(current.id);
    transcodeSessionRef.current = undefined;
    compatibilitySessionIdRef.current = undefined;
    compatibilityRequestRef.current = false;
    compatibilityFailedRef.current = false;
    setTranscodeSession(undefined);
    setIsPreparingCompatibleFormat(false);
    setCompatibilityStage(undefined);
    if (!bridge?.media) {
      setIsReleasingPrevious(false);
      setShowReleasingPrevious(false);
      return undefined;
    }
    setIsReleasingPrevious(true);
    setShowReleasingPrevious(false);
    const messageTimer = window.setTimeout(() => {
      if (!cancelled) setShowReleasingPrevious(true);
    }, 300);
    void bridge.media.preparePlayback()
      .catch(() => undefined)
      .finally(() => {
        if (cancelled) return;
        window.clearTimeout(messageTimer);
        setShowReleasingPrevious(false);
        setIsReleasingPrevious(false);
      });
    return () => {
      cancelled = true;
      window.clearTimeout(messageTimer);
    };
  }, [originalStreamUrl]);

  useEffect(() => () => {
    const current = transcodeSessionRef.current;
    if (current) void getDesktopBridge()?.media.stopTranscode(current.id);
  }, []);

  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge?.media) return undefined;
    return bridge.media.onState((state) => {
      if (state.id !== compatibilitySessionIdRef.current) return;
      if (state.status === "checking-source") {
        setCompatibilityStage("checking-source");
        return;
      }
      if (state.status === "transcoding") {
        setCompatibilityStage("transcoding");
        return;
      }
      if (state.status === "ready") {
        setTranscodeSession((current) => {
          if (!current || current.id !== state.id) return current;
          const ready = { ...current, ready: true };
          transcodeSessionRef.current = ready;
          return ready;
        });
        compatibilityRequestRef.current = false;
        setIsPreparingCompatibleFormat(false);
        setCompatibilityStage(undefined);
        setIsPlaying(true);
        return;
      }
      compatibilityRequestRef.current = false;
      compatibilityFailedRef.current = true;
      compatibilitySessionIdRef.current = undefined;
      transcodeSessionRef.current = undefined;
      setTranscodeSession(undefined);
      setIsPreparingCompatibleFormat(false);
      setCompatibilityStage(undefined);
      setPlaybackMode("fallback");
      const error = new Error(state.error ?? "Nao foi possivel preparar um formato compativel.");
       const failure = selectedEpisode?.id ? recordEpisodeFailure(connectionKey, selectedEpisode.id, error) : undefined;
      setEpisodeUnavailableReason(failure?.reason);
      setMediaError(failure?.reason ?? error.message);
    });
   }, [connectionKey, selectedEpisode?.id]);

  useEffect(() => {
    if (episodeId) {
      setSelectedEpisodeId(episodeId);
    }
  }, [episodeId]);

  useEffect(() => {
    const failure = getEpisodeFailure(connectionKey, selectedEpisode?.id);
    setEpisodeUnavailableReason(failure?.reason);
    if (failure) setMediaError(failure.reason);
  }, [connectionKey, selectedEpisode?.id]);

  useEffect(() => {
    playbackIntentRef.current = isPlaying;
  }, [activeStreamUrl, isPlaying]);

  useEffect(() => {
    mediaErrorRef.current = mediaError;
  }, [mediaError]);

  useEffect(() => {
    activePlaybackSessionRef.current = playbackSessionKey;
  }, [playbackSessionKey]);

  useEffect(() => {
    if (!isPlaying) {
      clearBufferRecovery();
    }
  }, [clearBufferRecovery, isPlaying]);

  useEffect(() => {
    return () => clearBufferRecovery();
  }, [clearBufferRecovery]);

  useEffect(() => {
    const video = videoRef.current;

    if (!video || !activeStreamUrl) {
      return undefined;
    }

    setMediaError(undefined);
    setMediaDuration(undefined);
    setIsBuffering(false);
    setBufferedAheadSeconds(0);
    mediaRetryRef.current = 0;
    isSwitchingSourceRef.current = true;
    pendingResumeRef.current = undefined;

    let hls: Hls | undefined;
    let isDisposed = false;
    const isHlsStream = activeStreamUrl.includes(".m3u8");
    const isLiveContent = item?.type === "channel";

    if (isHlsStream && video.canPlayType("application/vnd.apple.mpegurl") && !getDesktopBridge()?.media) {
      video.src = activeStreamUrl;
      video.load();
    } else if (isHlsStream) {
      void import("hls.js").then(({ default: HlsPlayer }) => {
        if (isDisposed) {
          return;
        }

        if (!HlsPlayer.isSupported()) {
          setMediaError("Este navegador nao oferece suporte a HLS para este stream.");
          return;
        }

        hls = new HlsPlayer({
          enableWorker: true,
          lowLatencyMode: false,
          startFragPrefetch: false,
          maxBufferLength: isLiveContent ? 10 : 20,
          maxMaxBufferLength: isLiveContent ? 20 : 40,
          maxBufferSize: isLiveContent ? 15 * 1000 * 1000 : 30 * 1000 * 1000,
          backBufferLength: isLiveContent ? 5 : 10,
          fragLoadingTimeOut: isLiveContent ? 10_000 : 20_000,
          manifestLoadingTimeOut: isLiveContent ? 5_000 : 20_000,
          levelLoadingTimeOut: isLiveContent ? 5_000 : 20_000,
          fragLoadingMaxRetry: isLiveContent ? 2 : 6,
          manifestLoadingMaxRetry: isLiveContent ? 1 : 4,
          levelLoadingMaxRetry: isLiveContent ? 1 : 4
        });
        hlsRef.current = hls;
        hls.loadSource(activeStreamUrl);
        hls.attachMedia(video);
        hls.on(HlsPlayer.Events.MANIFEST_PARSED, () => {
          if (!hls || hls.levels.length === 0) return;
          networkRetryRef.current = 0;
          hls.currentLevel = hls.levels.length - 1;
          const level = hls.levels[hls.levels.length - 1];
          setActiveResolution(formatResolution(level?.width, level?.height));
        });
        hls.on(HlsPlayer.Events.LEVEL_SWITCHED, (_event, data) => {
          const level = hls?.levels[data.level];
          setActiveResolution(formatResolution(level?.width, level?.height));
        });
        hls.on(HlsPlayer.Events.ERROR, (_event, data) => {
          if (data.fatal) {
            if (
              isLiveContent &&
              data.details === HlsPlayer.ErrorDetails.MANIFEST_PARSING_ERROR &&
              getDesktopBridge()?.media
            ) {
              void startCompatibilityTranscodeRef.current();
              hls?.destroy();
              hlsRef.current = undefined;
              return;
            }
            if (data.type === HlsPlayer.ErrorTypes.NETWORK_ERROR) {
              if (networkRetryRef.current < 2) {
                networkRetryRef.current += 1;
                window.setTimeout(() => hls?.startLoad(video.currentTime), networkRetryRef.current * 750);
                scheduleBufferRecovery();
                return;
              }
            }

            if (data.type === HlsPlayer.ErrorTypes.MEDIA_ERROR) {
              if (mediaRetryRef.current < 1) {
                mediaRetryRef.current += 1;
                hls?.recoverMediaError();
                scheduleBufferRecovery();
                return;
              }
            }

            if (isLiveContent && !transcodeSession && getDesktopBridge()?.media) {
              void startCompatibilityTranscodeRef.current();
              hls?.destroy();
              hlsRef.current = undefined;
              return;
            }
            if (!transcodeSession && streamAttempt + 1 < streamCandidates.length) {
              setPlaybackMode("fallback");
              setStreamAttempt((attempt) => attempt + 1);
              return;
            }
            if (!transcodeSession) {
              void startCompatibilityTranscodeRef.current();
              hls?.destroy();
              hlsRef.current = undefined;
              return;
            }
            setMediaError(isLiveContent ? "Este canal nao respondeu apos tentar os formatos disponiveis." : "Nao foi possivel decodificar este episodio, mesmo no modo compativel.");
            hls?.destroy();
            hlsRef.current = undefined;
            return;
          }

          if (data.details === HlsPlayer.ErrorDetails.BUFFER_STALLED_ERROR) {
            scheduleBufferRecovery();
          }
        });
      });
    } else {
      video.src = activeStreamUrl;
      video.load();
    }

    return () => {
      isSwitchingSourceRef.current = true;
      isDisposed = true;
      clearBufferRecovery();
      hls?.destroy();
      hlsRef.current = undefined;
      video.removeAttribute("src");
      video.load();
    };
  }, [activeStreamUrl, clearBufferRecovery, item?.type, scheduleBufferRecovery, streamAttempt, streamCandidates.length, transcodeSession]);

  useEffect(() => {
    if (
      !activeStreamUrl ||
      transcodeSession ||
      isPreparingCompatibleFormat ||
      completedDownload ||
      !getDesktopBridge()?.media ||
      activeStreamUrl.includes("/media/transcode/")
    ) {
      return undefined;
    }

    const isChannel = item?.type === "channel";
    const startedAt = Date.now();
    let startupTimeout = 0;
    const handleStartupTimeout = () => {
      const video = videoRef.current;
      if (!video || video.currentTime > 0.25 || video.readyState >= 2) {
        return;
      }

      if (isChannel) {
        void startCompatibilityTranscodeRef.current();
        return;
      }

      handleStreamFailureRef.current();
    };
    const armStartupTimeout = () => {
      window.clearTimeout(startupTimeout);
      const remaining = VOD_NATIVE_STARTUP_MAX_MS - (Date.now() - startedAt);
      startupTimeout = window.setTimeout(handleStartupTimeout, Math.max(0, Math.min(VOD_NATIVE_STARTUP_TIMEOUT_MS, remaining)));
    };
    const video = videoRef.current;
    if (isChannel) {
      startupTimeout = window.setTimeout(handleStartupTimeout, LIVE_NATIVE_STARTUP_TIMEOUT_MS);
    } else {
      armStartupTimeout();
      // Bytes chegando = conexao lenta, nao stream quebrado: renova o prazo.
      video?.addEventListener("progress", armStartupTimeout);
    }
    return () => {
      window.clearTimeout(startupTimeout);
      video?.removeEventListener("progress", armStartupTimeout);
    };
  }, [activeStreamUrl, completedDownload, isPreparingCompatibleFormat, item?.type, transcodeSession]);

  useEffect(() => {
    if (
      item?.type === "channel" ||
      !activePlaybackId ||
      !isCorruptedPlaybackProgress(activePlayback, declaredDurationSeconds)
    ) {
      return;
    }

    // Nao deixar uma gravacao de 12s continuar aparecendo como retomada.
    removeProgress(activePlaybackId);
  }, [activePlayback, activePlaybackId, declaredDurationSeconds, item?.type, removeProgress]);

  const activePlaybackRef = useRef(activePlayback);
  useEffect(() => {
    activePlaybackRef.current = activePlayback;
  }, [activePlayback]);

  useEffect(() => {
    const nextPosition = activePlaybackRef.current?.positionSeconds ?? 0;
    setPositionSeconds(nextPosition);
    lastSavedSecondRef.current = -1;
    lastProgressWriteAtRef.current = 0;
    pendingResumeRef.current = undefined;
    // O seek de retomada ocorre somente em handleLoadedMetadata, depois de
    // validar a duracao real da fonte. Fazer isso aqui permite um seek antes de
    // um manifesto temporario de 12 segundos estar pronto.
  }, [activePlaybackId, activeProfileId, connectionKey]);

  useEffect(() => {
    const video = videoRef.current;

    if (!video) {
      return;
    }

    if (isPlaying) {
      void video.play().catch((error: unknown) => {
        const name = error instanceof DOMException ? error.name : error instanceof Error ? error.name : "";
        if (name === "AbortError") return;
        if (name === "NotSupportedError") {
          handleStreamFailureRef.current();
          return;
        }
        if (name === "NotAllowedError" && !getDesktopBridge()) {
          if (!hasActivatedAudioRef.current) {
            video.muted = true;
            setAutoplayMuted(true);
            setAudioActivationRequired("activate");
            void video.play().catch(() => setIsPlaying(false));
            return;
          }
          setAudioActivationRequired("continue");
        }
        setIsPlaying(false);
      });
      return;
    }

    video.pause();
  }, [activeStreamUrl, isPlaying, item?.type]);

  useEffect(() => {
    if (!isPlaying || mediaError) {
      setAreControlsVisible(true);
      return undefined;
    }

    const timeoutId = window.setTimeout(() => {
      setAreControlsVisible(false);
    }, 5000);

    return () => window.clearTimeout(timeoutId);
  }, [isPlaying, lastInteractionAt, mediaError]);

  if (!item) {
    return <Navigate to="/catalog" replace />;
  }

  if (episodeId && !series) {
    return <Navigate to="/catalog/series" replace />;
  }

  const content = item;

  function getTrustedProgressDuration() {
    if (content.type === "channel") {
      return 0;
    }

    return declaredDurationSeconds || mediaDuration || 0;
  }

  function savePlaybackPosition(
    nextPosition: number,
    options: { force?: boolean; allowDuringSourceSwitch?: boolean } = {}
  ) {
    if (content.type === "channel") {
      return;
    }

    if (activePlaybackSessionRef.current !== playbackSessionKey) {
      return;
    }

    if (isSwitchingSourceRef.current && !options.allowDuringSourceSwitch) {
      return;
    }

    const trustedDuration = getTrustedProgressDuration();
    if (trustedDuration > 0 && nextPosition / trustedDuration >= 0.95) {
      markWatched(selectedEpisode?.id ?? content.id);
      return;
    }

    const now = Date.now();
    if (!options.force && now - lastProgressWriteAtRef.current < 5000) {
      return;
    }

    lastProgressWriteAtRef.current = now;
    lastSavedSecondRef.current = Math.floor(nextPosition);
    storeProgress(
      normalizePlaybackState({
        contentId: selectedEpisode?.id ?? content.id,
        positionSeconds: nextPosition,
        durationSeconds: trustedDuration || selectedEpisode?.durationSeconds || content.durationSeconds || 0
      })
    );

    if (selectedEpisode) {
      storeProgress(
        normalizePlaybackState({
          contentId: content.id,
          positionSeconds: nextPosition,
          durationSeconds: trustedDuration || selectedEpisode.durationSeconds || content.durationSeconds || 0
        })
      );
    }
  }

  function handleSeek(nextPosition: number) {
    if (videoRef.current && canSeek) {
      videoRef.current.currentTime = nextPosition;
    }

    setPositionSeconds(nextPosition);
    savePlaybackPosition(nextPosition, { force: true, allowDuringSourceSwitch: true });
  }

  function handleTimeUpdate() {
    const video = videoRef.current;

    if (!video) {
      return;
    }

    const nextPosition = Math.floor(video.currentTime);
    setPositionSeconds(nextPosition);

    savePlaybackPosition(nextPosition);
  }

  function handlePlayableMetadata() {
    const video = videoRef.current;

    if (!video || !Number.isFinite(video.duration)) {
      return;
    }

    const observedDuration = Math.floor(video.duration);
    const isLiveContent = content.type === "channel";
    if (!isLiveContent && !isTrustedOnDemandDuration(observedDuration, declaredDurationSeconds)) {
      return;
    }

    setMediaDuration(observedDuration);
    isSwitchingSourceRef.current = false;

    // Metadados podem ser emitidos varias vezes por HLS e pelo fallback. Cada
    // fonte recebe no maximo uma restauracao, evitando que saves posteriores
    // arrastem o video de volta para uma posicao antiga.
    if (resumeRestoreKeyRef.current === playbackSessionKey) {
      return;
    }

    const resumePosition = activePlaybackRef.current?.positionSeconds;
    const referenceDuration = declaredDurationSeconds || observedDuration;
    if (resumePosition && resumePosition < referenceDuration) {
      pendingResumeRef.current = { key: playbackSessionKey, positionSeconds: resumePosition };
      try {
        video.currentTime = resumePosition;
        if (Math.abs(video.currentTime - resumePosition) < 2) {
          resumeRestoreKeyRef.current = playbackSessionKey;
          pendingResumeRef.current = undefined;
        }
        return;
      } catch {
        pendingResumeRef.current = undefined;
      }
    }
    resumeRestoreKeyRef.current = playbackSessionKey;
  }

  seekHandlerRef.current = handleSeek;

  function handleLoadedMetadata() {
    handlePlayableMetadata();
  }

  function handleDurationChange() {
    handlePlayableMetadata();
  }

  function handleSeeked() {
    const pending = pendingResumeRef.current;
    const video = videoRef.current;
    if (!pending || pending.key !== playbackSessionKey || !video) {
      return;
    }

    if (Math.abs(video.currentTime - pending.positionSeconds) < 2) {
      resumeRestoreKeyRef.current = playbackSessionKey;
      pendingResumeRef.current = undefined;
    }
  }

  function updateBufferedState() {
    const video = videoRef.current;

    if (!video) {
      return 0;
    }

    const nextBufferedAhead = getBufferedAheadSeconds(video.buffered, video.currentTime);
    setBufferedAheadSeconds(nextBufferedAhead);

    return nextBufferedAhead;
  }

  function handleBufferingStart() {
    updateBufferedState();
    if (content.type === "channel") {
      setIsBuffering(false);
      scheduleBufferRecovery();
      return;
    }
    if (bufferIndicatorTimeoutRef.current === undefined) {
      bufferIndicatorTimeoutRef.current = window.setTimeout(() => {
        bufferIndicatorTimeoutRef.current = undefined;
        setIsBuffering(true);
      }, 800);
    }
    scheduleBufferRecovery();
  }

  function handleBufferingProgress() {
    const video = videoRef.current;
    const nextBufferedAhead = updateBufferedState();

    if (
      video &&
      hasEnoughStartupBuffer(video.buffered, video.currentTime, minimumStartupBufferSeconds)
    ) {
      if (bufferIndicatorTimeoutRef.current !== undefined) {
        window.clearTimeout(bufferIndicatorTimeoutRef.current);
        bufferIndicatorTimeoutRef.current = undefined;
      }
      clearBufferRecovery();
      setIsBuffering(false);
      // Se o vídeo parou por stall e já há buffer suficiente, retoma o play
      if (playbackIntentRef.current && video.paused && !video.ended) {
        void video.play().catch(() => {
          setIsPlaying(false);
        });
      }
      return;
    }

    if (nextBufferedAhead > 0 && !isPlaying) {
      setIsBuffering(false);
    }
  }

  function handleBufferingEnd() {
    if (bufferIndicatorTimeoutRef.current !== undefined) {
      window.clearTimeout(bufferIndicatorTimeoutRef.current);
      bufferIndicatorTimeoutRef.current = undefined;
    }
    clearBufferRecovery();
    updateBufferedState();
    isSwitchingSourceRef.current = false;
    setIsBuffering(false);
  }

  function handlePlaybackStarted() {
    clearEpisodeFailure(connectionKey, selectedEpisode?.id);
    if (content.type === "channel") setChannelHealth(content.id, { status: "available", candidateIndex: streamAttempt });
    setEpisodeUnavailableReason(undefined);
    handleBufferingEnd();
  }

  function handleNextEpisode() {
    if (!nextEpisode) {
      return;
    }

    savePlaybackPosition(videoRef.current?.currentTime ?? positionSeconds, { force: true });
    const nextProgress = playback[nextEpisode.id];
    setSelectedEpisodeId(nextEpisode.id);
    setPositionSeconds(nextProgress?.positionSeconds ?? 0);
    setIsPlaying(true);
    revealControls();

    if (series) {
      void navigate(`/watch/${series.id}/${nextEpisode.id}`);
    }
  }

  function handleSkipIntro() {
    const target = Math.min(INTRO_SKIP_TO_SECONDS, Math.max(durationSeconds - 1, 0));
    handleSeek(target);
    revealControls();
  }

  function handleWatchFromStart() {
    handleSeek(0);
    setIsPlaying(true);
    revealControls();
  }

  function handleActivateAudio() {
    const video = videoRef.current;
    hasActivatedAudioRef.current = true;
    setMuted(false);
    setAutoplayMuted(false);
    setAudioActivationRequired(undefined);
    if (volume === 0) {
      setVolume(1);
      localStorage.setItem("server-xtreme-volume", "1");
    }
    if (video) {
      video.muted = false;
      video.volume = volume === 0 ? 1 : volume;
      setIsPlaying(true);
      void video.play().catch(() => {
        setIsPlaying(false);
        setAudioActivationRequired("continue");
      });
    }
    revealControls();
  }

  function handleEnded() {
    markWatched(selectedEpisode?.id ?? content.id);
    if (selectedEpisode && !nextEpisode) markWatched(content.id);
    if (nextEpisode) {
      handleNextEpisode();
      return;
    }

    setIsPlaying(false);
  }

  function handleVolumeChange(next: number) {
    const normalized = Math.min(Math.max(next, 0), 1);
    setVolume(normalized);
    setMuted(normalized === 0);
    if (normalized > 0) {
      hasActivatedAudioRef.current = true;
      setAutoplayMuted(false);
      setAudioActivationRequired(undefined);
    }
    localStorage.setItem("server-xtreme-volume", String(normalized));
  }
  volumeHandlerRef.current = handleVolumeChange;

  function handleToggleMute() {
    const willMute = !(muted || autoplayMuted || volume === 0);
    if (!willMute) {
      handleActivateAudio();
      return;
    }
    setMuted(true);
    setAutoplayMuted(false);
    setAudioActivationRequired(undefined);
  }
  muteHandlerRef.current = handleToggleMute;

  function revealControls() {
    setAreControlsVisible(true);
    setLastInteractionAt(Date.now());
  }

  async function handleToggleCaptions() {
    // Já há legenda ativa: alterna visibilidade no próprio vídeo.
    setIsSubtitlePickerOpen(true);
    if (subtitles.length > 0) {
      revealControls();
      return;
    }
    setIsLoadingSubtitles(true);
    setSubtitleError(undefined);
    revealControls();

    try {
      const results = await searchSubtitles(content, selectedEpisode);
      setSubtitles(results);

      if (results.length === 0) {
        setSubtitleError("Nenhuma legenda encontrada para este titulo.");
      }
    } catch (error) {
      setSubtitleError(
        error instanceof Error ? error.message : "Nao foi possivel buscar legendas."
      );
    } finally {
      setIsLoadingSubtitles(false);
    }
  }

  function handleDisableSubtitles() {
    const tracks = videoRef.current?.textTracks;
    if (tracks) for (const track of Array.from(tracks)) track.mode = "disabled";
    if (subtitleUrl) URL.revokeObjectURL(subtitleUrl);
    setSubtitleUrl(undefined);
    setActiveSubtitleId(undefined);
    setIsSubtitlePickerOpen(false);
  }

  function handleStreamFailure() {
    if (!activeStreamUrl) return;
    if (completedDownload) {
      setMediaError("Nao foi possivel reproduzir o arquivo baixado. Tente reproduzir pelo stream ou baixar novamente.");
      return;
    }
    if (compatibilityFailedRef.current) {
      // O erro do modo compativel ja esta na tela; espera o usuario tocar em "Tentar novamente".
      if (!mediaErrorRef.current) setMediaError("Nao foi possivel reproduzir este conteudo. Toque em Tentar novamente.");
      return;
    }
    if (content.type === "channel" && !transcodeSession && getDesktopBridge()?.media) {
      void startCompatibilityTranscode();
      return;
    }
    if (!transcodeSession && streamAttempt + 1 < streamCandidates.length) {
      setPlaybackMode("fallback");
      setStreamAttempt((attempt) => attempt + 1);
      return;
    }
    if (!transcodeSession) {
      void startCompatibilityTranscode();
      return;
    }
    if (content.type === "channel") {
      setChannelHealth(content.id, { status: "unavailable", reason: "O canal nao respondeu durante a reproducao." });
    }
    setMediaError("Nao foi possivel reproduzir este conteudo. O servidor pode estar offline ou o arquivo pode estar corrompido.");
  }
  handleStreamFailureRef.current = handleStreamFailure;

  async function startCompatibilityTranscode() {
    if (!originalStreamUrl || isReleasingPrevious || compatibilityRequestRef.current || compatibilityFailedRef.current || transcodeSessionRef.current || completedDownload) return;
    const bridge = getDesktopBridge();
    if (!bridge) {
      setMediaError("Este formato exige o modo de compatibilidade do aplicativo instalado.");
      return;
    }
    compatibilityRequestRef.current = true;
    setMediaError(undefined);
    setIsPreparingCompatibleFormat(true);
    setCompatibilityStage("checking-source");
    setPlaybackMode("transcoding");
    try {
      const candidates = streamCandidates.length > 0 ? streamCandidates : [originalStreamUrl];
      const session = await bridge.media.startTranscode(candidates, { live: content.type === "channel" });
      const pending = { id: session.id, url: session.url, ready: false };
      compatibilitySessionIdRef.current = session.id;
      transcodeSessionRef.current = pending;
      setTranscodeSession(pending);
    } catch (error) {
      compatibilityRequestRef.current = false;
      compatibilityFailedRef.current = true;
      setPlaybackMode("fallback");
      const message = error instanceof Error ? error.message : "Nao foi possivel preparar um formato compativel.";
      const failure = selectedEpisode
        ? recordEpisodeFailure(connectionKey, selectedEpisode.id, error)
        : undefined;
      setEpisodeUnavailableReason(failure?.reason);
      setMediaError(failure?.reason ?? message);
      setIsPreparingCompatibleFormat(false);
      setCompatibilityStage(undefined);
    }
  }
  startCompatibilityTranscodeRef.current = startCompatibilityTranscode;

  function handleRetryStream() {
    const current = transcodeSessionRef.current;
    if (current) void getDesktopBridge()?.media.stopTranscode(current.id);
    transcodeSessionRef.current = undefined;
    compatibilitySessionIdRef.current = undefined;
    compatibilityRequestRef.current = false;
    compatibilityFailedRef.current = false;
    setTranscodeSession(undefined);
    setIsPreparingCompatibleFormat(false);
    setCompatibilityStage(undefined);
    clearEpisodeFailure(connectionKey, selectedEpisode?.id);
    setEpisodeUnavailableReason(undefined);
    setMediaError(undefined);
    setStreamAttempt(0);
    setPlaybackMode("native");
    const video = videoRef.current;
    if (video) {
      video.load();
      void video.play().catch(() => setIsPlaying(false));
    }
  }

  async function handleDownload() {
    if (!originalStreamUrl || content.type === "channel") return;
    const bridge = getDesktopBridge();
    if (!bridge) {
      setDownloadActionError("Downloads estao disponiveis apenas no aplicativo instalado.");
      return;
    }
    const target = selectedEpisode ?? content;
    const extension = new URL(originalStreamUrl).pathname.split(".").pop() || "mp4";
    setDownloadActionError(undefined);
    try {
      await bridge.downloads.enqueue({
        contentId: target.id,
        seriesId: selectedEpisode ? content.id : undefined,
        title: selectedEpisode
          ? `${content.title} - S${selectedEpisode.season}E${selectedEpisode.episode} - ${selectedEpisode.title}`
          : content.title,
        url: originalStreamUrl,
        extension
      });
    } catch (error) {
      setDownloadActionError(error instanceof Error ? error.message : "Nao foi possivel iniciar o download.");
    }
  }

  async function handleSelectSubtitle(result: SubtitleResult) {
    setSubtitleError(undefined);

    try {
      if (subtitleUrl) {
        URL.revokeObjectURL(subtitleUrl);
      }

      const url = await getSubtitleTrackUrl(result.fileId);
      setSubtitleUrl(url);
      setActiveSubtitleId(result.fileId);
      setIsSubtitlePickerOpen(false);
    } catch (error) {
      setSubtitleError(
        error instanceof Error ? error.message : "Nao foi possivel carregar a legenda."
      );
    }
  }

  fullscreenHandlerRef.current = () => {
    void handleFullscreen();
  };

  async function handleFullscreen() {
    const element = playerShellRef.current;

    if (!element) {
      return;
    }

    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
        return;
      }

      await element.requestFullscreen();
    } catch {
      setMediaError("Nao foi possivel ativar tela cheia neste navegador.");
    }
  }

  return (
    <div className="mx-auto max-w-canvas">
      <button
        type="button"
        onClick={() => void navigate(-1)}
        data-focusable="true"
        className="focus-card mb-4 inline-flex items-center gap-2 rounded-lg border border-white/10 bg-surface-container px-3 py-2 text-sm text-on-surface-variant"
      >
        <ArrowLeft aria-hidden="true" size={18} />
        {series ? "Serie" : "Catalog"}
      </button>

      <section
        ref={playerShellRef}
        data-focusable="true"
        data-testid="player-shell"
        tabIndex={-1}
        onClick={revealControls}
        onFocusCapture={() => {
          revealControls();
        }}
        onKeyDown={revealControls}
        onMouseMove={revealControls}
        onPointerMove={revealControls}
        onTouchStart={revealControls}
        className={getPlayerShellClass(isFullscreen, !shouldShowControls)}
      >
        {!activeStreamUrl ? (
          <div className={["absolute inset-0 bg-gradient-to-br", content.backdropTone].join(" ")} />
        ) : null}
        {activeStreamUrl ? (
          <video
            ref={videoRef}
            className="absolute inset-0 h-full w-full bg-black object-contain"
            poster={securePosterUrl}
            preload="auto"
            playsInline
            onClick={() => setIsPlaying((current) => !current)}
            onCanPlay={handleBufferingEnd}
            onCanPlayThrough={handleBufferingEnd}
            onDurationChange={handleDurationChange}
            onLoadedMetadata={handleLoadedMetadata}
            onPlaying={handlePlaybackStarted}
            onProgress={handleBufferingProgress}
            onSeeked={handleSeeked}
            onStalled={handleBufferingStart}
            onTimeUpdate={handleTimeUpdate}
            onWaiting={handleBufferingStart}
            onPlay={() => setIsPlaying(true)}
            onPause={() => {
              setIsPlaying(false);
              if (content.type !== "channel" && !isSwitchingSourceRef.current) {
                savePlaybackPosition(videoRef.current?.currentTime ?? positionSeconds, { force: true });
              }
            }}
            onEnded={handleEnded}
            onError={handleStreamFailure}
          >
            {subtitleUrl ? (
              <track kind="subtitles" src={subtitleUrl} srcLang="pt" label="Português" default />
            ) : null}
          </video>
        ) : null}
        {content.imageUrl ? (
          <SecureImage
            src={content.imageUrl}
            alt=""
            className={[
              "absolute inset-0 h-full w-full object-cover opacity-50",
              activeStreamUrl ? "hidden" : ""
            ].join(" ")}
          />
        ) : null}
        {!activeStreamUrl ? (
          <div className="absolute inset-0 bg-[radial-gradient(circle_at_50%_40%,rgba(255,255,255,0.15),transparent_22%),linear-gradient(180deg,transparent,rgba(0,0,0,0.76))]" />
        ) : null}
        <div
          className={[
            "absolute left-4 top-4 rounded-full border border-white/10 bg-surface-container/70 px-3 py-1 font-mono text-xs uppercase transition-opacity duration-300",
            shouldShowControls ? "opacity-100" : "opacity-0"
          ].join(" ")}
        >
          {activeStreamUrl ? `Now Playing${activeResolution ? ` · ${activeResolution}` : ""}${playbackMode === "transcoding" ? " · modo compativel" : ""}` : "Preview"}
        </div>
        {audioActivationRequired ? (
          <div className="absolute bottom-28 left-1/2 z-20 -translate-x-1/2 lg:bottom-32">
            <button
              type="button"
              data-focusable="true"
              onClick={handleActivateAudio}
              className="focus-card rounded-lg border border-primary-container/60 bg-primary-container px-5 py-3 font-display text-sm font-bold text-on-primary shadow-glow"
            >
              {audioActivationRequired === "activate" ? "Ativar som" : "Continuar com som"}
            </button>
          </div>
        ) : null}
        {mediaError ? (
          <div className="absolute left-4 right-4 top-16 rounded-xl border border-error/40 bg-error-container/70 p-4 text-sm leading-6 text-error backdrop-blur-xl">
            <span>{mediaError}</span>
            <button type="button" data-focusable="true" onClick={handleRetryStream} className="focus-card ml-3 rounded-lg border border-error/40 px-3 py-1 font-semibold">Tentar novamente</button>
          </div>
        ) : null}
        {showReleasingPrevious ? (
          <div className="absolute left-4 right-4 top-16 rounded-xl border border-primary-container/30 bg-surface/90 p-4 font-mono text-xs uppercase tracking-wide text-primary-container backdrop-blur-xl">
            Encerrando reproducao anterior...
          </div>
        ) : null}
        {isPreparingCompatibleFormat && !mediaError ? (
          <div className="absolute left-4 right-4 top-16 rounded-xl border border-primary-container/30 bg-surface/90 p-4 font-mono text-xs uppercase tracking-wide text-primary-container backdrop-blur-xl">
            {compatibilityStage === "checking-source"
              ? "Localizando stream valido..."
              : "Preparando formato compativel... Isso pode levar alguns segundos."}
          </div>
        ) : null}
        {activeStreamUrl && !isPlaying && !mediaError && !isPreparingCompatibleFormat ? (
          <div data-testid="paused-indicator" aria-hidden="true" className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
            <div className="flex h-20 w-20 items-center justify-center rounded-full bg-black/40 text-white/80 backdrop-blur-sm">
              <Pause size={36} fill="currentColor" />
            </div>
          </div>
        ) : null}
        {keyboardNotice ? (
          <div
            key={keyboardNotice.key}
            data-testid="player-keyboard-notice"
            className="pointer-events-none absolute left-1/2 top-1/2 z-10 -translate-x-1/2 -translate-y-1/2 rounded-full border border-white/10 bg-surface-container/70 px-5 py-2 font-mono text-sm text-on-surface backdrop-blur-xl"
          >
            {keyboardNotice.text}
          </div>
        ) : null}
        {content.type !== "channel" && isBuffering && !mediaError ? (
          <div
            data-testid="buffering-indicator"
            className="absolute left-4 right-4 top-16 rounded-xl border border-primary-container/30 bg-surface/80 p-4 font-mono text-xs uppercase tracking-wide text-primary-container backdrop-blur-xl"
          >
            Carregando buffer...
            {bufferedAheadSeconds > 0 ? ` ${Math.floor(bufferedAheadSeconds)}s prontos` : null}
          </div>
        ) : null}
        {shouldOfferSkipIntro ? (
          <div className="absolute bottom-28 right-4 z-10 lg:bottom-32">
            <button
              type="button"
              data-focusable="true"
              onClick={handleSkipIntro}
              className="focus-card flex items-center gap-2 rounded-lg border border-white/20 bg-black/60 px-4 py-3 font-display text-sm font-semibold text-on-surface backdrop-blur-xl hover:bg-black/80"
            >
              <SkipForward aria-hidden="true" size={20} />
              Pular abertura
            </button>
          </div>
        ) : null}
        {shouldPromptNextEpisode && nextEpisode ? (
          <div className="absolute bottom-28 right-4 z-10 flex max-w-xs flex-col items-end gap-2 lg:bottom-32">
            <span className="rounded-full border border-white/10 bg-surface-container/80 px-3 py-1 font-mono text-[10px] uppercase tracking-wide text-on-surface-variant backdrop-blur-xl">
              A seguir · {Math.ceil(remainingSeconds ?? 0)}s
            </span>
            <button
              type="button"
              data-focusable="true"
              onClick={handleNextEpisode}
              className="focus-card flex items-center gap-2 rounded-lg border border-primary-container/60 bg-primary-container/20 px-4 py-3 text-left text-primary shadow-glow backdrop-blur-xl"
            >
              <SkipForward aria-hidden="true" size={20} />
              <span className="min-w-0">
                <span className="block font-display text-sm font-semibold">Próximo episódio</span>
                <span className="block truncate text-xs text-on-surface-variant">
                  {nextEpisode.title}
                </span>
              </span>
            </button>
          </div>
        ) : null}
        <PlayerControls
          isPlaying={isPlaying}
          isVisible={shouldShowControls}
          positionSeconds={positionSeconds}
          durationSeconds={durationSeconds}
          hasNextEpisode={Boolean(nextEpisode)}
          isLive={!canSeek && content.type === "channel"}
          previewSrc={seekPreviewSrc}
          remainingLabel={content.type === "channel" ? undefined : remainingLabel}
          captionsActive={Boolean(activeSubtitleId)}
          onNextEpisode={handleNextEpisode}
          onTogglePlay={() => setIsPlaying((current) => !current)}
          onSeek={handleSeek}
          onFullscreen={() => {
            void handleFullscreen();
          }}
          onToggleCaptions={() => {
            void handleToggleCaptions();
          }}
          volume={volume}
          muted={muted || autoplayMuted || volume === 0}
          onToggleMute={handleToggleMute}
          onVolumeChange={handleVolumeChange}
        />
        {isSubtitlePickerOpen ? (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
            <div className="w-full max-w-md rounded-xl border border-white/10 bg-surface-container p-5 shadow-2xl">
              <div className="mb-4 flex items-center justify-between">
                <h3 className="font-display text-lg font-bold text-on-surface">Legendas</h3>
                <button
                  type="button"
                  data-focusable="true"
                  onClick={() => setIsSubtitlePickerOpen(false)}
                  className="focus-card rounded-lg border border-white/10 px-3 py-1 text-sm text-on-surface-variant"
                >
                  Fechar
                </button>
              </div>

              {subtitleUrl ? (
                <button type="button" data-focusable="true" onClick={handleDisableSubtitles} className="focus-card mb-3 w-full rounded-lg border border-white/10 bg-surface-container-high p-3 text-left text-sm">Desativar legendas</button>
              ) : null}

              {isLoadingSubtitles ? (
                <p className="py-6 text-center font-mono text-xs uppercase text-on-surface-variant">
                  Buscando legendas...
                </p>
              ) : null}

              {subtitleError ? (
                <div className="rounded-lg border border-error/40 bg-error-container/30 p-3 text-sm leading-6 text-error">
                  {subtitleError}
                </div>
              ) : null}

              {!isLoadingSubtitles && subtitles.length > 0 ? (
                <ul className="max-h-72 space-y-2 overflow-y-auto">
                  {subtitles.map((subtitle) => (
                    <li key={subtitle.fileId}>
                      <button
                        type="button"
                        data-focusable="true"
                        onClick={() => {
                          void handleSelectSubtitle(subtitle);
                        }}
                        className={[
                          "focus-card flex w-full items-center justify-between gap-3 rounded-lg border p-3 text-left",
                          activeSubtitleId === subtitle.fileId
                            ? "border-primary-container bg-primary-container/15 text-primary"
                            : "border-white/10 bg-surface-container-high/60 text-on-surface"
                        ].join(" ")}
                      >
                        <span className="min-w-0 flex-1 truncate text-sm">{subtitle.release}</span>
                        <span className="shrink-0 font-mono text-[10px] uppercase text-on-surface-variant">
                          {subtitle.language} · {subtitle.downloads}↓
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          </div>
        ) : null}
      </section>

      <section className="mb-8 grid gap-8 xl:grid-cols-[1fr_360px]">
        <div>
          <div className="mb-3 flex flex-wrap gap-2">
            {content.genres.map((genre) => (
              <span
                key={genre}
                className="rounded-md border border-primary-container/20 bg-primary-container/10 px-2 py-1 font-mono text-xs uppercase text-primary-container"
              >
                {genre}
              </span>
            ))}
          </div>
          <h1 className="font-display text-4xl font-bold text-on-surface lg:text-5xl">
            {content.title}
          </h1>
          <p className="mt-4 max-w-3xl text-lg leading-8 text-on-surface-variant">
            {content.description}
          </p>
          {content.type !== "channel" && originalStreamUrl ? (
            <button type="button" data-focusable="true" onClick={() => void handleDownload()} className="focus-card mt-5 inline-flex items-center gap-2 rounded-lg border border-white/10 bg-surface-container px-4 py-3 font-semibold"><Download size={18} />Baixar {selectedEpisode ? "episodio" : "filme"}</button>
          ) : null}
          {downloadActionError ? <p className="mt-2 text-sm text-error">{downloadActionError}</p> : null}

          <div className="mt-6 flex flex-wrap gap-3">
            {activeStreamUrl && content.type !== "channel" ? (
              <button
                type="button"
                data-focusable="true"
                onClick={handleWatchFromStart}
                className="focus-card flex h-12 items-center gap-2 rounded-lg border border-primary-container/60 bg-primary-container/20 px-4 font-semibold text-primary"
              >
                <RotateCcw aria-hidden="true" size={20} />
                Assistir do começo
              </button>
            ) : null}
            <button
              type="button"
              data-focusable="true"
              onClick={() => toggleFavorite(content.id)}
              className="focus-card flex h-12 items-center gap-2 rounded-lg border border-white/10 bg-surface-container px-4 text-on-surface"
            >
              <Heart
                aria-hidden="true"
                className={isFavorite ? "fill-error text-error" : "text-on-surface-variant"}
                size={20}
              />
              Favorite
            </button>
          </div>

          {content.type === "series" ? (
            <section className="mt-8">
              <div className="mb-3 flex items-center justify-between gap-4">
                <h2 className="font-display text-2xl font-bold text-on-surface">Temporadas</h2>
                {isLoadingEpisodes ? (
                  <span className="font-mono text-xs uppercase text-on-surface-variant">
                    Carregando...
                  </span>
                ) : null}
              </div>
              {episodeError ? (
                <div className="rounded-xl border border-error/40 bg-error-container/30 p-4 text-sm leading-6 text-error">
                  <span>{episodeError}</span>
                  <button
                    type="button"
                    data-focusable="true"
                    onClick={() => {
                      if (series) invalidateSeriesDetails(series, connection);
                      setEpisodeLoadAttempt((attempt) => attempt + 1);
                    }}
                    className="focus-card ml-3 rounded-lg border border-error/40 px-3 py-1 font-semibold"
                  >
                    Tentar novamente
                  </button>
                </div>
              ) : null}
              {seasonGroups.length > 0 ? (
                <div className="mb-5 flex gap-3 overflow-x-auto pb-2">
                  {seasonGroups.map((group) => (
                    <button
                      key={group.season}
                      type="button"
                      data-focusable="true"
                      aria-pressed={group.season === activeViewSeason}
                      onClick={() => setViewSeason(group.season)}
                      className={[
                        "focus-card shrink-0 rounded-lg border px-4 py-3 font-display text-sm font-semibold",
                        group.season === activeViewSeason
                          ? "border-primary-container bg-primary-container/15 text-primary shadow-glow"
                          : "border-white/10 bg-surface-container/70 text-on-surface-variant"
                      ].join(" ")}
                    >
                      Temporada {group.season}
                      {group.season === selectedEpisode?.season ? (
                        <span className="ml-2 font-mono text-[10px] uppercase text-primary-container">
                          assistindo
                        </span>
                      ) : null}
                    </button>
                  ))}
                </div>
              ) : null}
              {viewedEpisodes.length > 0 ? (
                <div className="grid gap-3 md:grid-cols-2">
                  {viewedEpisodes.map((episode) => (
                    <button
                      key={episode.id}
                      type="button"
                      data-focusable="true"
                      aria-pressed={selectedEpisode?.id === episode.id}
                      onClick={() => {
                        setSelectedEpisodeId(episode.id);
                        setPositionSeconds(0);
                        setIsPlaying(false);
                        void navigate(`/watch/${content.id}/${episode.id}`);
                      }}
                      className={[
                        "focus-card relative overflow-hidden rounded-xl border p-4 text-left",
                        selectedEpisode?.id === episode.id
                          ? "border-primary-container bg-primary-container/15 text-primary shadow-glow"
                          : "border-white/10 bg-surface-container/70 text-on-surface"
                      ].join(" ")}
                    >
                      <span className="font-mono text-xs uppercase text-on-surface-variant">
                        S{episode.season} E{episode.episode}
                      </span>
                      <span className="mt-1 block font-display text-lg font-semibold">
                        {episode.title}
                      </span>
                      <span className="mt-2 line-clamp-2 block text-sm leading-6 text-on-surface-variant">
                        {episode.description}
                      </span>
                      <EpisodeProgress
                        positionSeconds={playback[episode.id]?.positionSeconds}
                        durationSeconds={
                          playback[episode.id]?.durationSeconds || episode.durationSeconds
                        }
                      />
                    </button>
                  ))}
                </div>
              ) : null}
            </section>
          ) : null}
        </div>

        <dl className="grid grid-cols-2 gap-3 xl:grid-cols-1">
          <InfoTile label="Type" value={content.type} />
          <InfoTile label="Duration" value={formatDuration(durationSeconds)} />
          <InfoTile label="Quality" value={content.quality.join(", ")} />
          <InfoTile label="Year" value={String(content.year ?? "Live")} />
        </dl>
      </section>

      <CatalogRail title="Up Next" items={related} />
    </div>
  );
}

function InfoTile({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-white/10 bg-surface-container/60 p-4">
      <dt className="font-mono text-xs uppercase text-on-surface-variant">{label}</dt>
      <dd className="mt-1 font-display text-lg font-semibold text-on-surface">{value}</dd>
    </div>
  );
}

function EpisodeProgress({
  positionSeconds,
  durationSeconds
}: {
  positionSeconds?: number;
  durationSeconds?: number;
}) {
  if (!positionSeconds || !durationSeconds) {
    return null;
  }

  const progress = getProgressRatio({
    contentId: "episode",
    positionSeconds,
    durationSeconds,
    updatedAt: new Date().toISOString()
  });
  const remainingLabel = formatRemainingTime(durationSeconds - positionSeconds);

  return (
    <>
      <span className="mt-3 block font-mono text-xs uppercase text-primary-container">
        {remainingLabel}
      </span>
      <span className="absolute bottom-0 left-0 h-1 w-full bg-white/15">
        <span
          className="block h-full bg-primary-container"
          style={{ width: `${progress * 100}%` }}
        />
      </span>
    </>
  );
}
