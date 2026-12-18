"use client";

import React, { useEffect, useRef, useCallback, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { getYoutubeId, sanitizeForFilename, formatTimestamp, saveImage, canCaptureTab, captureTab, youtubeThumbnail, vivaldiFrame, videoFrame, relayImageUrl, relayVideoUrl, hasTimelapse, loadTimelapseManifest, openTimelapse, timelapseBase } from "@/lib/utils";
import type { WebcamLink } from "@/lib/types";

declare const videojs: any;
const STREAM_RETRY_DELAYS = [1500, 4000, 8000];
// A paused live stream keeps downloading, so a camera off screen for a while lets go of its stream.
const UNLOAD_DELAY = 8000;

interface VideoPlayerProps {
  webcam: WebcamLink;
  playerId: string;
  autoplay: boolean;
  resortId?: string;
  webcamIndex?: number;
  resortName?: string;
  webcamName?: string;
  onBookmark?: () => void;
  isBookmarked?: boolean;
}

type BookmarkVariant = "default" | "error" | "link" | "youtube" | "vivaldi" | null;

export function VideoPlayer({
  webcam,
  playerId,
  autoplay,
  resortId,
  webcamIndex,
  resortName,
  webcamName,
  onBookmark,
  isBookmarked,
}: VideoPlayerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const playerHostRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<any>(null);
  const disposedRef = useRef(false);
  const [controlsReady, setControlsReady] = useState(false);
  const [bookmarkVariant, setBookmarkVariant] = useState<BookmarkVariant>(null);
  const [hasFrames, setHasFrames] = useState(false);
  const { t } = useI18n();
  const catalogName = webcam.name;

  // Cameras whose frames the relay has stored (one every ten minutes) get a timelapse button, as in main.js.
  useEffect(() => {
    setHasFrames(false);
    if (!resortId || !catalogName) return;
    let cancelled = false;
    hasTimelapse(resortId, catalogName, timelapseBase()).then((available) => {
      if (!cancelled) setHasFrames(available);
    });
    return () => {
      cancelled = true;
    };
  }, [resortId, catalogName]);

  const showTimelapse = useCallback(async () => {
    if (!resortId) return;
    const base = timelapseBase();
    const manifest = await loadTimelapseManifest(base);
    const [start, end] = (manifest?.quiet ?? "").split("-");
    openTimelapse({
      resortId,
      name: catalogName,
      title: webcamName || catalogName,
      base,
      text: {
        title: t("timelapse.title"),
        play: t("timelapse.play"),
        pause: t("timelapse.pause"),
        speed: t("timelapse.speed"),
        close: t("buttons.close"),
        last24h: t("timelapse.last24h"),
        loading: t("timelapse.loading"),
        empty: t("timelapse.empty"),
        error: t("timelapse.error"),
        hint: start && end ? t("timelapse.hint", { start, end }) : t("timelapse.hintAllDay"),
        dayLabel: (day: string) => t("timelapse.day", { month: Number(day.slice(4, 6)), day: Number(day.slice(6, 8)) }),
      },
    });
  }, [resortId, catalogName, webcamName, t]);

  const videoType = webcam.video_type;
  const videoUrl = videoType === "image" ? relayImageUrl(webcam.video || "") : relayVideoUrl(webcam.video || webcam.link || "");

  const showToast = useCallback((message: string, type: string = "success") => {
    const container = containerRef.current;
    if (!container) return;
    const toast = document.createElement("div");
    toast.className = `alert alert-${type} position-absolute top-0 start-50 translate-middle-x mt-3 toast-message`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.classList.add("fade-out");
      setTimeout(() => toast.remove(), 500);
    }, 2000);
  }, []);

  // Mirrors the capture buttons in main.js; save-image.mjs does the work for both.
  const capture = useCallback(async () => {
    const host = playerHostRef.current;
    if (!host) return;
    const filename = `capture_${sanitizeForFilename(resortName || "resort")}_${sanitizeForFilename(webcamName || "webcam")}_${formatTimestamp()}.jpg`;
    const save = async (picture: unknown, message = t("messages.captureSuccess")) => {
      const saved = await saveImage(picture, filename, { hint: t("messages.captureHint"), save: t("buttons.savePhoto"), close: t("buttons.close") });
      if (saved) showToast(message, "success");
    };
    try {
      const iframe = host.querySelector("iframe");
      const video = host.querySelector("video");
      if (videoType === "vivaldi" && iframe) await save(vivaldiFrame(iframe));
      else if (videoType === "image") {
        const image = host.querySelector("img");
        if (!image?.src) showToast(t("errors.videoNotLoaded"), "warning");
        else await save(fetch(image.src).then((response) => response.blob()));
      } else if (iframe) {
        const youtubeId = videoType === "youtube" ? getYoutubeId(videoUrl) : null;
        if (canCaptureTab() || !youtubeId) await save(captureTab(iframe));
        else await save(youtubeThumbnail(youtubeId), t("messages.captureThumbnail"));
      } else if (video) {
        if (video.readyState < 2) { showToast(t("errors.videoNotLoaded"), "warning"); return; }
        let frame: unknown;
        try { frame = videoFrame(video); } catch (error) {
          if (!canCaptureTab()) throw error;
          frame = captureTab(video);
        }
        await save(frame);
      }
    } catch (error) {
      // Declining the browser's tab-sharing prompt is not a failure.
      if ((error as Error).name !== "NotAllowedError") showToast(t("errors.captureError"), "danger");
    }
  }, [resortName, webcamName, videoType, videoUrl, showToast, t]);

  const togglePip = useCallback(() => {
    const playerHost = playerHostRef.current;
    if (!playerHost) return;
    const video = playerHost.querySelector("video") as HTMLVideoElement | null;
    if (!video) return;
    if (document.pictureInPictureElement) {
      document.exitPictureInPicture().catch(console.error);
    } else if (video.requestPictureInPicture) {
      video.requestPictureInPicture().catch(console.error);
    }
  }, []);

  useEffect(() => {
    const playerHost = playerHostRef.current;
    if (!playerHost || !videoUrl) return;

    disposedRef.current = false;
    setControlsReady(false);
    setBookmarkVariant(null);

    // Cleanup previous player
    if (playerRef.current && typeof playerRef.current.dispose === "function") {
      try {
        playerRef.current.dispose();
      } catch {
        // ignore
      }
      playerRef.current = null;
    }
    playerHost.innerHTML = "";

    if (videoType === "vivaldi") {
      const params = videoUrl.split(":");
      if (params.length === 2) {
        const channel = params[0];
        const serial = params[1];
        const iframeContainer = document.createElement("div");
        iframeContainer.className = "iframe-container";
        iframeContainer.innerHTML = `<iframe src="/vivaldi.html?channel=${channel}&serial=${serial}&autoplay=${autoplay}" allowfullscreen title="${webcamName || 'Vivaldi player'}"></iframe>`;
        playerHost.appendChild(iframeContainer);
        setControlsReady(true);
        if (onBookmark && resortId !== undefined && webcamIndex !== undefined) {
          setBookmarkVariant("vivaldi");
        }
      } else {
        playerHost.innerHTML = `<div class="error-message">${t("errors.invalidVivaldiUrl") || "Invalid vivaldi video URL format."}</div>`;
        if (onBookmark && resortId !== undefined && webcamIndex !== undefined) {
          setBookmarkVariant("error");
        }
      }
      return;
    }

    if (videoType === "iframe") {
      const iframeContainer = document.createElement("div");
      iframeContainer.className = "iframe-container";
      iframeContainer.innerHTML = `<iframe src="${videoUrl}" allowfullscreen title="${webcamName || 'Video player'}"></iframe>`;
      playerHost.appendChild(iframeContainer);
      setControlsReady(true);
      if (onBookmark && resortId !== undefined && webcamIndex !== undefined) {
        setBookmarkVariant(canCaptureTab() ? "vivaldi" : "link");
      }
      return;
    }

    if (videoType === "youtube") {
      const ytId = getYoutubeId(videoUrl);
      if (ytId) {
        const ytContainer = document.createElement("div");
        ytContainer.className = "iframe-container";
        ytContainer.innerHTML = `<iframe src="https://www.youtube.com/embed/${ytId}?autoplay=${autoplay ? "1" : "0"}&mute=1" allowfullscreen title="${webcamName || 'YouTube player'}"></iframe>`;
        playerHost.appendChild(ytContainer);
        setControlsReady(true);
        if (onBookmark && resortId !== undefined && webcamIndex !== undefined) {
          setBookmarkVariant("youtube");
        }
      }
      return;
    }

    if (videoType === "image") {
      // Still cameras publish a JPEG instead of a stream; the relay refreshes it every few seconds for all viewers.
      const image = document.createElement("img");
      image.alt = webcamName || "";
      image.style.cssText = "display:block;width:100%;aspect-ratio:16/9;object-fit:contain;background:#000";
      playerHost.appendChild(image);
      let objectUrl: string | null = null;
      let cancelled = false;
      const refresh = () => {
        if (cancelled || document.hidden) return;
        fetch(videoUrl, { cache: "no-store" })
          .then((response) => (response.ok ? response.blob() : Promise.reject(new Error(`HTTP ${response.status}`))))
          .then((blob) => {
            if (cancelled) return;
            const next = URL.createObjectURL(blob);
            image.src = next;
            if (objectUrl) URL.revokeObjectURL(objectUrl);
            objectUrl = next;
          })
          .catch(() => {});
      };
      refresh();
      const timer = window.setInterval(refresh, 10000);
      setControlsReady(true);
      if (onBookmark && resortId !== undefined && webcamIndex !== undefined) {
        setBookmarkVariant("vivaldi");
      }
      return () => {
        cancelled = true;
        disposedRef.current = true;
        window.clearInterval(timer);
        if (objectUrl) URL.revokeObjectURL(objectUrl);
      };
    }

    if (videoType === "link") {
      const linkContainer = document.createElement("div");
      linkContainer.className = "d-flex justify-content-center align-items-center link-container";
      const linkBtn = document.createElement("a");
      linkBtn.href = videoUrl;
      linkBtn.target = "_blank";
      linkBtn.rel = "noopener noreferrer";
      linkBtn.className = "btn btn-primary btn-lg";
      linkBtn.innerHTML = `<i class="bi bi-box-arrow-up-right me-2" aria-hidden="true"></i>${t("buttons.externalLink") || "Open Link"}`;
      linkContainer.appendChild(linkBtn);
      playerHost.appendChild(linkContainer);
      setControlsReady(true);
      if (onBookmark && resortId !== undefined && webcamIndex !== undefined) {
        setBookmarkVariant("link");
      }
      return;
    }

    // Default: HLS via video.js
    const videoEl = document.createElement("video");
    videoEl.id = `webcam-player-${playerId}`;
    videoEl.className = "video-js vjs-theme-forest vjs-big-play-centered";
    videoEl.setAttribute("controls", "");
    videoEl.setAttribute("muted", "");
    videoEl.setAttribute("playsinline", "");
    videoEl.setAttribute("preload", "none");
    videoEl.setAttribute("crossorigin", "anonymous");

    const source = document.createElement("source");
    source.src = videoUrl;
    source.type = "application/x-mpegURL";
    videoEl.appendChild(source);

    playerHost.appendChild(videoEl);

    // With autoplay on, only the cameras on screen play, as main.js does.
    let visible = false;
    let unloaded = false;
    let unloadTimer: ReturnType<typeof setTimeout> | undefined;
    const syncPlayback = () => {
      const player = playerRef.current;
      if (!autoplay || !player || player.isDisposed()) return;
      if (visible && !document.hidden) {
        clearTimeout(unloadTimer);
        unloadTimer = undefined;
        if (unloaded) {
          unloaded = false;
          player.src({ src: videoUrl, type: "application/x-mpegURL" });
        }
        if (player.paused()) player.play()?.catch(() => {});
        return;
      }
      if (!player.paused()) player.pause();
      if (unloaded || unloadTimer) return;
      unloadTimer = setTimeout(() => {
        unloadTimer = undefined;
        if (player.isDisposed() || !player.paused()) return;
        unloaded = true;
        player.reset();
      }, UNLOAD_DELAY);
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.intersectionRatio >= 0.3;
      syncPlayback();
    }, { threshold: [0, 0.3] });
    observer.observe(playerHost);
    document.addEventListener("visibilitychange", syncPlayback);

    // Wait for videojs to be available (loaded via CDN in layout)
    let retryCount = 0;
    const maxRetries = 50; // 5 seconds max

    const initPlayer = () => {
      if (disposedRef.current) return;

      if (typeof videojs === "undefined") {
        retryCount++;
        if (retryCount < maxRetries) {
          setTimeout(initPlayer, 100);
        } else {
          playerHost.innerHTML = `<div class="error-message">${t("errors.videoPlayerError") || "Video player failed to load"}</div>`;
          if (onBookmark && resortId !== undefined && webcamIndex !== undefined) {
            setBookmarkVariant("error");
          }
        }
        return;
      }
      try {
        const player = videojs(`webcam-player-${playerId}`, {
          autoplay: false,
          muted: true,
          controls: true,
          preload: "none",
          fluid: true,
          html5: {
            hls: {
              enableLowInitialPlaylist: true,
              smoothQualityChange: true,
              overrideNative: true,
            },
            nativeVideoTracks: false,
            nativeAudioTracks: false,
          },
          controlBar: {
            captionsButton: false,
            pictureInPictureToggle: false,
          },
          notSupportedMessage: t("errors.videoPlayback") || "Video playback error",
        });

        setControlsReady(true);
        if (onBookmark && resortId !== undefined && webcamIndex !== undefined) {
          setBookmarkVariant("default");
        }

        // A dropped connection or a page that slept in the background ends a stream; most come back within seconds.
        let retries = 0;
        player.on("playing", () => { setTimeout(() => { if (!player.isDisposed() && !player.paused()) retries = 0; }, 15000); });
        player.on("error", () => {
          if (retries < STREAM_RETRY_DELAYS.length) {
            const wasPlaying = autoplay || player.hasStarted();
            player.error(null);
            setTimeout(() => {
              if (player.isDisposed()) return;
              player.src({ src: videoUrl, type: "application/x-mpegURL" });
              if (wasPlaying) player.play()?.catch(() => {});
            }, STREAM_RETRY_DELAYS[retries++]);
            return;
          }
          // Dispose old player before showing error UI
          if (playerRef.current && typeof playerRef.current.dispose === "function") {
            try {
              playerRef.current.dispose();
            } catch {
              // ignore
            }
            playerRef.current = null;
          }

          const directLink = webcam.link || null;
          let errorHtml = `<div class="error-message"><p>${t("errors.videoPlayback") || "Video playback error"}</p>`;
          errorHtml += '<div class="d-flex justify-content-center gap-2 mt-3 flex-wrap">';
          if (directLink) {
            errorHtml += `<a href="${directLink}" target="_blank" rel="noopener noreferrer" class="btn btn-primary"><i class="bi bi-box-arrow-up-right me-2" aria-hidden="true"></i>${t("buttons.originalLink") || "Original"}</a>`;
          }
          errorHtml += `<button class="btn btn-secondary retry-button"><i class="bi bi-arrow-clockwise me-2" aria-hidden="true"></i>${t("buttons.retry") || "Retry"}</button>`;
          errorHtml += "</div></div>";
          setControlsReady(false);
          playerHost.innerHTML = errorHtml;
          if (onBookmark && resortId !== undefined && webcamIndex !== undefined) {
            setBookmarkVariant("error");
          }

          const retryBtn = playerHost.querySelector(".retry-button");
          if (retryBtn) {
            retryBtn.addEventListener("click", (e) => {
              e.preventDefault();
              setControlsReady(false);
              setBookmarkVariant(null);
              playerHost.innerHTML = "";
              playerHost.appendChild(videoEl);
              retryCount = 0;
              initPlayer();
            });
          }
        });

        playerRef.current = player;
        unloaded = false;
        player.ready(syncPlayback);
      } catch (e) {
        console.error("Error creating video player:", e);
        playerHost.innerHTML = `<div class="error-message">${t("errors.videoPlayerError") || "Video player error"}</div>`;
        if (onBookmark && resortId !== undefined && webcamIndex !== undefined) {
          setBookmarkVariant("error");
        }
      }
    };

    initPlayer();

    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", syncPlayback);
      clearTimeout(unloadTimer);
      disposedRef.current = true;
      if (playerRef.current && typeof playerRef.current.dispose === "function") {
        try {
          playerRef.current.dispose();
        } catch {
          // ignore
        }
        playerRef.current = null;
      }
    };
  }, [videoUrl, videoType, autoplay, playerId, t, webcam.link, webcamName]);

  if (!videoUrl) {
    return <div className="error-message">{t("errors.noVideoStream") || "No video stream available"}</div>;
  }

  const showCaptureButton =
    controlsReady && videoType !== "link" && (videoType !== "iframe" || canCaptureTab());
  const showPipButton = controlsReady && (!videoType || videoType === undefined);
  const showBookmarkButton =
    bookmarkVariant !== null && onBookmark && resortId !== undefined && webcamIndex !== undefined;
  const bookmarkClassName =
    bookmarkVariant === "error"
      ? "bookmark-button bookmark-button-error"
      : bookmarkVariant === "link"
        ? "bookmark-button bookmark-button-link"
        : bookmarkVariant === "youtube"
          ? "bookmark-button bookmark-button-youtube"
          : bookmarkVariant === "vivaldi"
            ? "bookmark-button bookmark-button-vivaldi"
            : "bookmark-button";
  return (
    <div className="video-container" ref={containerRef}>
      <div className="video-player-host" ref={playerHostRef} />
      {/* Video content rendered imperatively via useEffect */}
      {showCaptureButton && (
        <button className="capture-button" onClick={capture} aria-label={t("buttons.capture") || "Capture"}>
          <i className="bi bi-camera" aria-hidden="true" /> {t("buttons.capture") || "Capture"}
        </button>
      )}
      {hasFrames && (
        <button className="timelapse-button" onClick={showTimelapse} aria-label={t("timelapse.button")}>
          <i className="bi bi-clock-history" aria-hidden="true" />
          {t("timelapse.button")}
        </button>
      )}
      {showPipButton && (
        <button className="pip-button" onClick={togglePip} aria-label="Picture in Picture">
          <i className="bi bi-pip" aria-hidden="true" /> PIP
        </button>
      )}
      {showBookmarkButton && (
        <button
          className={`${bookmarkClassName}${isBookmarked ? " active" : ""}`}
          onClick={onBookmark}
          aria-label={isBookmarked ? (t("buttons.removeBookmark") || "Remove Bookmark") : (t("buttons.bookmark") || "Bookmark")}
          aria-pressed={isBookmarked}
        >
          <span className="bookmark-icon">
            <i className={`bi ${isBookmarked ? "bi-bookmark-fill" : "bi-bookmark"}`} aria-hidden="true" />
          </span>
          {t("buttons.bookmark") || "Bookmark"}
        </button>
      )}
    </div>
  );
}
