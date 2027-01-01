function showGlobalToast(message, type = 'info', duration = 3000) {
  let container = document.querySelector('.global-toast-container');
  if (!container) {
    container = document.createElement('div');
    container.className = 'global-toast-container';
    document.body.appendChild(container);
  }

  const toast = document.createElement('div');
  toast.className = `global-toast ${type}`;
  toast.textContent = message;
  container.appendChild(toast);

  setTimeout(() => {
    toast.classList.add('fade-out');
    setTimeout(() => {
      toast.remove();
      if (container.children.length === 0) {
        container.remove();
      }
    }, 300);
  }, duration);
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = resolve;
    script.onerror = () => {
      script.remove();
      reject(new Error(`${src} did not load`));
    };
    document.head.appendChild(script);
  });
}

// Runs `load` once; a failed attempt may be repeated.
function once(load) {
  let promise = null;
  return () => promise ||= load().catch(error => { promise = null; throw error; });
}

// The player (about 160 KB) loads when a page with cameras opens, or in a quiet moment on the home page, so the next
// click finds it ready. Its styles go before main.css, which overrides them.
const loadVideoJs = once(() => {
  const siteStyles = document.querySelector('link[rel="stylesheet"][href*="main.css"]');
  const styles = ['video.js@8.23.3/dist/video-js.min.css', '@videojs/themes@1/dist/forest/index.css'].map(path => new Promise(resolve => {
    const href = `https://cdn.jsdelivr.net/npm/${path}`;
    if (document.querySelector(`link[href="${href}"]`)) { resolve(); return; }
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.onload = link.onerror = resolve;
    siteStyles.before(link);
  }));
  return Promise.all([loadScript('https://cdn.jsdelivr.net/npm/video.js@8.23.3/dist/alt/video.novtt.min.js'), ...styles]);
});

// The forecast page's charts. The date adapter registers itself with Chart.js, so it comes second.
const loadCharts = once(() => loadScript('https://cdn.jsdelivr.net/npm/chart.js@4.6.4/dist/chart.umd.min.js')
  .then(() => loadScript('https://cdn.jsdelivr.net/npm/chartjs-adapter-date-fns@3.0.0/dist/chartjs-adapter-date-fns.bundle.min.js')));

if (location.hash) loadVideoJs().catch(() => {});
else {
  addEventListener('load', () => {
    if (navigator.connection?.saveData) return;
    (window.requestIdleCallback || setTimeout)(() => loadVideoJs().catch(() => {}));
  });
}

// The catalog is asked for before the modules and translations arrive, since every page needs it.
const catalogRequest = fetch('links.json', { cache: 'no-cache' });
catalogRequest.catch(() => {});

document.addEventListener('DOMContentLoaded', async function () {
  const translated = i18n.init();
  const [
    { relayVideoUrl, relayImageUrl },
    { BOOKMARKS_CHANGED, resortBookmarks, toggleResortBookmark },
    { saveImage, canCaptureTab, captureTab, youtubeThumbnail, vivaldiFrame, videoFrame },
    { latestWeather, isWeatherStale, weatherOutageSince, weatherTimeParts, forecastLocations, wetBulbTemperature, canMakeSnow },
    { SLOPE_SESSIONS, currentOperatingPhase, formatStatusTime, isStatusVisible, itemDisplayName, levelClass, scheduleSlots, sortStatusItems },
    { hasTimelapse, loadTimelapseManifest, openTimelapse, timelapseBase },
    { applyReorders },
  ] = await Promise.all([
    import('./stream-routing.mjs'), import('./resort-bookmarks.mjs'), import('./save-image.mjs'), import('./weather-data.mjs'), import('./slope-status.mjs'),
    import('./timelapse-viewer.mjs'), import('./webcam-reorders.mjs')
  ]);
  await translated;

  const t = (key, params) => i18n.t(key, params);
  const getResortName = (resort) => i18n.getResortName(resort.id, resort.name);
  const getWebcamName = (resort, webcamIndex, defaultName) => i18n.getWebcamName(resort.id, webcamIndex, defaultName);
  const getWeatherLocationName = (name) => i18n.getWeatherLocationName(name);

  const toggleMenu = document.querySelector('.toggle-menu');
  const sidebar = document.querySelector('.sidebar');
  const sidebarBackdrop = document.querySelector('.sidebar-backdrop');
  const mainContent = document.querySelector('.main-content');
  const basicTitle = t('site.title');
  let activePlayers = [];
  let activeVivaldiPlayers = []; // Track Vivaldi iframes for concurrent stream management
  let quadPlayers = [null, null, null, null];
  let activeResort = null;
  let activeWebcam = null;
  let data = [];
  let weatherData = [];
  let isMobile = window.innerWidth <= 768;
  let favorites = loadFavorites();
  let settings = loadSettings();
  let quadSelections = loadQuadState();

  function loadSettings() {
    try {
      const settingsData = localStorage.getItem('webcamSettings');
      if (settingsData) {
        const parsed = JSON.parse(settingsData);
        // Mobile autoplay defaulted to off before version 2, and any setting change saved that default.
        if (typeof parsed.autoplay === 'undefined' || (parsed.settingsVersion !== 2 && isMobile)) {
          parsed.autoplay = true;
        }
        parsed.settingsVersion = 2;
        if (typeof parsed.darkMode === 'undefined') {
          parsed.darkMode = true;
        }
        return parsed;
      }
    } catch (e) {
      console.error('Error loading settings:', e);
    }

    return {
      autoplay: true,
      settingsVersion: 2,
      darkMode: true,
      quadViewOpen: false
    };
  }

  // Data saver turns autoplay off unless the user switched it on while data saver was active.
  function dataSaverOn() {
    return Boolean(navigator.connection && navigator.connection.saveData);
  }

  function autoplayEnabled() {
    return settings.autoplay && (!dataSaverOn() || settings.autoplayOnDataSaver === true);
  }

  function saveSettings() {
    try {
      localStorage.setItem('webcamSettings', JSON.stringify(settings));
    } catch (e) {
      console.error('Error saving settings:', e);
    }
  }

  function loadQuadState() {
    try {
      const stored = localStorage.getItem('quadViewSelections');
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed)) {
          while (parsed.length < 4) parsed.push('');
          return parsed.slice(0, 4).map(item => (typeof item === 'string' ? item : ''));
        }
      }
    } catch (e) {
      console.error('Error loading quad selections:', e);
    }
    return ['', '', '', ''];
  }

  function saveQuadState() {
    try {
      localStorage.setItem('quadViewSelections', JSON.stringify(quadSelections));
    } catch (e) {
      console.error('Error saving quad selections:', e);
    }
  }

  function applyTheme() {
    if (settings.darkMode === false) {
      document.body.classList.add('light-mode');
      document.documentElement.setAttribute('data-theme', 'light');
    } else {
      document.body.classList.remove('light-mode');
      document.documentElement.setAttribute('data-theme', 'dark');
    }
    updateQuadPageTheme();
  }

  const settingsButton = document.getElementById('settingsButton');
  const settingsModal = document.getElementById('settingsModal');
  const closeSettingsModal = document.getElementById('closeSettingsModal');
  const autoplayToggle = document.getElementById('autoplayToggle');
  const themeToggle = document.getElementById('themeToggle');

  applyTheme();
  autoplayToggle.checked = autoplayEnabled();
  if (themeToggle) {
    themeToggle.checked = settings.darkMode !== false;
  }

  autoplayToggle.addEventListener('change', function () {
    settings.autoplay = this.checked;
    if (dataSaverOn()) settings.autoplayOnDataSaver = this.checked;
    saveSettings();
  });

  if (themeToggle) {
    themeToggle.addEventListener('change', function () {
      settings.darkMode = this.checked;
      applyTheme();
      saveSettings();
    });
  }

  const languageSelect = document.getElementById('languageSelect');
  if (languageSelect) {
    languageSelect.value = i18n.getLanguage();
    languageSelect.addEventListener('change', async function () {
      await i18n.setLanguage(this.value);
      document.documentElement.lang = this.value;
      window.location.reload();
    });
  }

  settingsButton.addEventListener('click', function () {
    settingsModal.style.display = 'block';
  });

  closeSettingsModal.addEventListener('click', function () {
    settingsModal.style.display = 'none';
  });

  window.addEventListener('click', function (event) {
    if (event.target === settingsModal) {
      settingsModal.style.display = 'none';
    }
  });

  const infoButton = document.getElementById('infoButton');
  const infoModal = document.getElementById('infoModal');

  const siteNotice = document.querySelector('.site-notice');
  if (siteNotice) {
    const setNoticeOffset = () => {
      const height = siteNotice.offsetHeight;
      const margin = height ? parseFloat(getComputedStyle(siteNotice).marginBottom) || 0 : 0;
      document.documentElement.style.setProperty('--notice-offset', `${height + margin}px`);
    };
    setNoticeOffset();
    new ResizeObserver(setNoticeOffset).observe(siteNotice);
  }
  const closeInfoModal = document.getElementById('closeInfoModal');

  infoButton.addEventListener('click', function () {
    infoModal.style.display = 'flex';
  });

  closeInfoModal.addEventListener('click', function () {
    infoModal.style.display = 'none';
  });

  window.addEventListener('click', function (event) {
    if (event.target === infoModal) {
      infoModal.style.display = 'none';
    }
  });

  const addToHomeButton = document.getElementById('addToHomeButton');
  const installationModal = document.getElementById('installationModal');
  const closeModal = document.getElementById('closeModal');
  const quadViewButton = document.getElementById('quadViewButton');
  const quadViewContainer = document.getElementById('quadViewContainer');
  const quadBackButton = document.getElementById('quadBackButton');
  const quadSelects = Array.from(document.querySelectorAll('.quad-select'));
  const quadVideoContainers = Array.from(document.querySelectorAll('.quad-video'));

  addToHomeButton.addEventListener('click', function () {
    installationModal.style.display = 'block';
    setTimeout(function () {
      installationModal.classList.add('active');
    }, 10);
  });

  closeModal.addEventListener('click', function () {
    installationModal.classList.remove('active');
    setTimeout(function () {
      installationModal.style.display = 'none';
    }, 400);
  });

  installationModal.addEventListener('click', function (event) {
    if (event.target === installationModal) {
      closeModal.click();
    }
  });

  function disposeQuadPlayers() {
    quadPlayers.forEach((player, idx) => {
      if (player && typeof player.dispose === 'function') {
        try {
          player.dispose();
        } catch (e) {
          console.error('Error disposing quad player', e);
        }
      }
      quadPlayers[idx] = null;
    });
    quadVideoContainers.forEach(container => {
      container.innerHTML = '';
    });
  }

  function loadQuadSlot(slotIndex, value, skipSave = false) {
    const container = quadVideoContainers[slotIndex];
    if (!container) return;

    if (quadPlayers[slotIndex] && typeof quadPlayers[slotIndex].dispose === 'function') {
      quadPlayers[slotIndex].dispose();
    }
    quadPlayers[slotIndex] = null;
    container.innerHTML = '';

    if (!value) {
      quadSelections[slotIndex] = '';
      if (!skipSave) {
        saveQuadState();
      }
      return;
    }

    const [resortId, webcamIndexStr] = value.split('||');
    const webcamIndex = parseInt(webcamIndexStr, 10);
    const resort = data.find(r => r.id === resortId);
    if (!resort || isNaN(webcamIndex)) return;

    const webcams = resort.links || resort.webcams || [];
    const webcam = webcams[webcamIndex];
    if (!webcam) return;

    const videoUrl = webcam.video || webcam.link;
    if (!videoUrl) return;

    const player = createVideoPlayer(videoUrl, container, `quad-${resortId}-${webcamIndex}`, webcam.video_type, true);
    if (player) {
      quadPlayers[slotIndex] = player;
    }
    quadSelections[slotIndex] = value;
    if (!skipSave) {
      saveQuadState();
    }
  }

  function updateQuadPageTheme() {
    const quadPage = document.getElementById('quadViewPage');
    if (!quadPage) return;
    if (settings.darkMode === false) {
      quadPage.classList.add('light-mode');
    } else {
      quadPage.classList.remove('light-mode');
    }
  }

  function populateQuadSelects() {
    if (!Array.isArray(data) || data.length === 0) return;
    if (window.quadSelectsInitialized) return;
    window.quadSelectsInitialized = true;

    const dropdowns = document.querySelectorAll('.custom-dropdown');

    // Close dropdowns when clicking outside
    document.addEventListener('click', function (e) {
      if (!e.target.closest('.custom-dropdown')) {
        document.querySelectorAll('.custom-dropdown').forEach(d => d.classList.remove('active'));
      }
    });

    dropdowns.forEach((dropdown, idx) => {
      const trigger = dropdown.querySelector('.dropdown-trigger');
      const menu = dropdown.querySelector('.dropdown-menu');
      const searchInput = dropdown.querySelector('.dropdown-search');
      const list = dropdown.querySelector('.dropdown-list');
      const slotIndex = parseInt(dropdown.getAttribute('data-slot'));

      // Toggle dropdown
      trigger.addEventListener('click', function () {
        const isActive = dropdown.classList.contains('active');
        // Close others
        document.querySelectorAll('.custom-dropdown').forEach(d => d.classList.remove('active'));

        if (!isActive) {
          dropdown.classList.add('active');
          searchInput.value = '';
          filterItems('');
          searchInput.focus();
        }
      });

      // Search functionality
      searchInput.addEventListener('input', function (e) {
        filterItems(e.target.value.toLowerCase());
      });

      function filterItems(query) {
        const items = list.querySelectorAll('.dropdown-item');
        const groups = list.querySelectorAll('.dropdown-group');

        groups.forEach(group => {
          let hasVisibleItems = false;
          const groupItems = group.querySelectorAll('.dropdown-item');

          groupItems.forEach(item => {
            const text = item.textContent.toLowerCase();
            if (text.includes(query)) {
              item.style.display = 'flex';
              hasVisibleItems = true;
            } else {
              item.style.display = 'none';
            }
          });

          const header = group.querySelector('.dropdown-group-header');
          if (header) {
            // Check if resort name matches
            if (header.textContent.toLowerCase().includes(query)) {
              groupItems.forEach(item => {
                item.style.display = 'flex';
                hasVisibleItems = true;
              });
            }
            header.style.display = hasVisibleItems ? 'block' : 'none';
          }
        });
      }

      // Populate list
      list.innerHTML = '';

      // Add "None" option
      const noneGroup = document.createElement('div');
      noneGroup.className = 'dropdown-group';
      const noneItem = document.createElement('div');
      noneItem.className = 'dropdown-item';
      noneItem.textContent = t('camera.none');
      noneItem.dataset.value = '';
      noneItem.addEventListener('click', () => selectItem('', t('camera.select')));
      noneGroup.appendChild(noneItem);
      list.appendChild(noneGroup);

      data.forEach(resort => {
        const webcams = resort.links || resort.webcams || [];
        if (webcams.length === 0) return;

        const group = document.createElement('div');
        group.className = 'dropdown-group';

        const header = document.createElement('div');
        header.className = 'dropdown-group-header';
        header.textContent = getResortName(resort);
        group.appendChild(header);

        webcams.forEach((webcam, webcamIndex) => {
          const videoUrl = webcam.video || webcam.link;
          if (!videoUrl) return;

          const item = document.createElement('div');
          item.className = 'dropdown-item';
          const webcamDisplayName = getWebcamName(resort, webcamIndex, webcam.name) || t('camera.default') + ` ${webcamIndex + 1}`;
          item.innerHTML = `<i class="bi bi-camera-video"></i> ${webcamDisplayName}`;
          item.dataset.value = `${resort.id}||${webcamIndex}`;

          item.addEventListener('click', () => {
            const label = `${getResortName(resort)} - ${webcamDisplayName}`;
            selectItem(item.dataset.value, label);
          });

          group.appendChild(item);
        });

        list.appendChild(group);
      });

      function selectItem(value, label) {
        trigger.textContent = label;
        dropdown.classList.remove('active');

        list.querySelectorAll('.dropdown-item').forEach(i => i.classList.remove('selected'));
        const selectedItem = list.querySelector(`.dropdown-item[data-value="${value}"]`);
        if (selectedItem) selectedItem.classList.add('selected');

        loadQuadSlot(slotIndex, value);
      }

      const savedValue = quadSelections[idx] || '';
      if (savedValue) {
        const [rId, wIdx] = savedValue.split('||');
        const resort = data.find(r => r.id === rId);
        if (resort) {
          const webcams = resort.links || resort.webcams || [];
          const webcam = webcams[parseInt(wIdx)];
          if (webcam) {
            const webcamDisplayName = getWebcamName(resort, parseInt(wIdx), webcam.name) || t('camera.default') + ` ${parseInt(wIdx) + 1}`;
            const label = `${getResortName(resort)} - ${webcamDisplayName}`;
            trigger.textContent = label;
            // Mark as selected
            setTimeout(() => {
              const item = list.querySelector(`.dropdown-item[data-value="${savedValue}"]`);
              if (item) item.classList.add('selected');
            }, 0);
            loadQuadSlot(idx, savedValue, true);
          }
        }
      } else {
        loadQuadSlot(idx, '', true);
      }
    });
  }

  function openQuadView(setHash = false) {
    if (!quadViewContainer) return;
    quadViewContainer.classList.add('active');
    document.body.classList.add('quad-view-open');
    disposeAllPlayers();
    populateQuadSelects();
    updateQuadPageTheme();
    if (setHash) {
      window.location.hash = 'quad';
    }
    settings.quadViewOpen = true;
    saveSettings();
  }

  function closeQuadView(updateHash = false) {
    if (!quadViewContainer) return;
    quadViewContainer.classList.remove('active');
    document.body.classList.remove('quad-view-open');
    disposeQuadPlayers();
    if (updateHash && window.location.hash === '#quad') {
      window.location.hash = '';
    }
    settings.quadViewOpen = false;
    saveSettings();
  }

  function updateFloatingLayout() {
    const buttons = [
      document.getElementById('addToHomeButton'),
      document.getElementById('settingsButton'),
      document.getElementById('quadViewButton')
    ];
    const container = document.querySelector('.floating-button-group');
    if (!container) return;

    buttons.forEach(btn => {
      if (btn) {
        container.appendChild(btn);
      }
    });
  }

  updateFloatingLayout();

  if (settings.quadViewOpen) {
    openQuadView(true);
  }

  if (quadViewButton) {
    quadViewButton.addEventListener('click', function () {
      openQuadView(true);
    });
  }

  if (quadBackButton) {
    quadBackButton.addEventListener('click', function () {
      closeQuadView(true);
    });
  }

  const quadAddToHomeButton = document.getElementById('quadAddToHomeButton');
  if (quadAddToHomeButton) {
    quadAddToHomeButton.addEventListener('click', function () {
      const installationModal = document.getElementById('installationModal');
      if (installationModal) {
        installationModal.style.display = 'block';
        setTimeout(function () {
          installationModal.classList.add('active');
        }, 10);
      }
    });
  }

  quadSelects.forEach((select, idx) => {
    select.addEventListener('change', function () {
      loadQuadSlot(idx, this.value);
    });
  });

  function loadFavorites() {
    try {
      const favoritesData = localStorage.getItem('webcamFavorites');
      return favoritesData ? JSON.parse(favoritesData) : [];
    } catch (e) {
      console.error('Error loading favorites:', e);
      return [];
    }
  }

  function saveFavorites() {
    try {
      localStorage.setItem('webcamFavorites', JSON.stringify(favorites));
    } catch (e) {
      console.error('Error saving favorites:', e);
    }
  }

  function isFavorite(resortId, webcamIndex) {
    return favorites.some(f => f.resortId === resortId && f.webcamIndex === webcamIndex);
  }

  function toggleFavorite(resortId, webcamIndex, webcamName, videoUrl, videoType) {
    const index = favorites.findIndex(f => f.resortId === resortId && f.webcamIndex === webcamIndex);

    if (index === -1) {
      favorites.push({
        resortId,
        webcamIndex,
        webcamName,
        resortName: data.find(r => r.id === resortId)?.name || '',
        videoUrl,
        videoType
      });
    } else {
      favorites.splice(index, 1);
    }

    saveFavorites();
    updateFavoriteButtons();
    updateFavoritesDisplay();
  }

  function updateFavoriteButtons() {
    document.querySelectorAll('.bookmark-button').forEach(btn => {
      const resortId = btn.getAttribute('data-resort-id');
      const webcamIndex = parseInt(btn.getAttribute('data-webcam-index'));

      if (isFavorite(resortId, webcamIndex)) {
        btn.classList.add('active');
        btn.querySelector('.bookmark-icon').innerHTML = '<i class="bi bi-bookmark-fill"></i>';
      } else {
        btn.classList.remove('active');
        btn.querySelector('.bookmark-icon').innerHTML = '<i class="bi bi-bookmark"></i>';
      }
    });
  }

  // Bookmarked resorts open their slope map straight away.
  async function renderResortBookmarks() {
    const { index } = await loadSlopeMapIndex();
    const row = document.getElementById('resort-bookmarks');
    const resorts = resortBookmarks().map(id => data.find(resort => resort.id === id)).filter(resort => resort && index[resort.id]);
    row.hidden = !resorts.length;
    row.querySelector('div').replaceChildren(...resorts.map(resort => {
      const link = element('a', 'resort-bookmark');
      link.href = `slope-map.html?resort=${resort.id}`;
      const icon = element('img');
      icon.src = `maps/${resort.id}-icon.png`;
      icon.alt = '';
      link.append(icon, element('span', '', getResortName(resort)));
      return link;
    }));
  }
  addEventListener(BOOKMARKS_CHANGED, renderResortBookmarks);

  function updateFavoritesDisplay() {
    renderResortBookmarks();
    const favoritesContainer = document.getElementById('favorites-container');
    const favoritesGrid = document.getElementById('favorites-grid');

    if (!favoritesContainer || !favoritesGrid) {
      console.error("Favorites container or grid not found");
      return;
    }

    if (favorites.length === 0) {
      const instruction = document.createElement('div');
      instruction.className = 'instruction';
      instruction.innerHTML = `<p>${t('bookmarks.empty')}<br>${t('bookmarks.browserOnly')}</p>`;
      favoritesContainer.appendChild(instruction);
    }

    favoritesContainer.style.display = 'block';
    favoritesGrid.innerHTML = '';

    if (window.location.hash === '') {
      const favoritesSection = favoritesContainer.closest('.content-section');
      if (favoritesSection) {
        favoritesSection.style.display = 'block';
      }
    } else {
      const favoritesSection = favoritesContainer.closest('.content-section');
      if (favoritesSection) {
        favoritesSection.style.display = 'none';
      }
    }

    if (activePlayers && activePlayers.length > 0) {
      activePlayers = activePlayers.filter(player => {
        const id = player.el_?.id;
        if (id && id.includes('favorite-player')) {
          player.dispose();
          return false;
        }
        return true;
      });
    }

    favorites.forEach((favorite, idx) => {
      const videoCard = document.createElement('div');
      videoCard.className = 'video-card favorite-card';
      videoCard.draggable = true;
      videoCard.setAttribute('data-index', idx);

      const dragHandle = document.createElement('div');
      dragHandle.className = 'drag-handle';
      dragHandle.innerHTML = '<i class="bi bi-grip-vertical"></i>';
      videoCard.appendChild(dragHandle);

      const headerContainer = document.createElement('div');
      headerContainer.className = 'favorites-header-container';

      const header = document.createElement('div');
      header.className = 'favorite-header';

      const locationName = document.createElement('span');
      locationName.className = 'favorite-location cursor-pointer';
      locationName.textContent = favorite.webcamName;
      locationName.addEventListener('click', function () {
        const hash = `${favorite.resortId}/${favorite.webcamIndex}`;
        window.location.hash = hash;
      });

      const resortName = document.createElement('span');
      resortName.className = 'favorite-resort';
      resortName.textContent = favorite.resortName;

      header.appendChild(locationName);
      header.appendChild(resortName);
      headerContainer.appendChild(header);

      const removeButton = document.createElement('button');
      removeButton.className = 'favorites-remove-button';
      removeButton.innerHTML = '<i class="bi bi-trash"></i>';
      removeButton.setAttribute('title', t('buttons.removeBookmark'));
      removeButton.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        toggleFavorite(favorite.resortId, favorite.webcamIndex);
      });

      headerContainer.appendChild(removeButton);
      videoCard.appendChild(headerContainer);

      const videoContainer = document.createElement('div');
      videoContainer.className = 'video-container';
      videoCard.appendChild(videoContainer);

      favoritesGrid.appendChild(videoCard);

      if (favorite.videoUrl) {
        const playerId = `favorite-player-${idx}`;
        const currentResort = data.find(resort => resort.id === favorite.resortId);
        const currentWebcam = (currentResort?.links || currentResort?.webcams || [])[favorite.webcamIndex];
        const offline = isOfflineWebcam(currentWebcam);
        if (offline) videoCard.classList.add('is-offline');
        const player = createVideoPlayer(
          currentWebcam?.video || currentWebcam?.link || favorite.videoUrl,
          videoContainer,
          playerId,
          currentWebcam ? currentWebcam.video_type : favorite.videoType,
          gridAutoplay(offline, currentWebcam ? currentWebcam.video_type : favorite.videoType)
        );
        if (player) activePlayers.push(player);
      }

      videoCard.addEventListener('dragstart', handleDragStart);
      videoCard.addEventListener('dragover', handleDragOver);
      videoCard.addEventListener('dragenter', handleDragEnter);
      videoCard.addEventListener('dragleave', handleDragLeave);
      videoCard.addEventListener('drop', handleDrop);
      videoCard.addEventListener('dragend', handleDragEnd);
    });

    updateAllResortsWeather();
    setTimeout(manageVideoPlayback, 500);
  }

  let draggedItem = null;
  let dragSourceIndex = -1;

  function handleDragStart(e) {
    draggedItem = this;
    dragSourceIndex = parseInt(this.getAttribute('data-index'));

    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/html', this.innerHTML);

    this.classList.add('dragging');

    document.querySelectorAll('.favorite-card').forEach(card => {
      if (card !== this) {
        card.classList.add('drop-target');
      }
    });
  }

  function handleDragOver(e) {
    if (e.preventDefault) {
      e.preventDefault();
    }
    e.dataTransfer.dropEffect = 'move';
    return false;
  }

  function handleDragEnter(e) {
    this.classList.add('drag-over');
  }

  function handleDragLeave(e) {
    this.classList.remove('drag-over');
  }

  function handleDrop(e) {
    e.stopPropagation();
    e.preventDefault();

    this.classList.remove('drag-over');

    if (draggedItem === this) {
      return false;
    }

    const dropTargetIndex = parseInt(this.getAttribute('data-index'));

    if (dragSourceIndex !== -1 && dropTargetIndex !== -1) {
      const itemToMove = favorites[dragSourceIndex];

      favorites.splice(dragSourceIndex, 1);

      favorites.splice(dropTargetIndex, 0, itemToMove);

      saveFavorites();

      updateFavoritesDisplay();
    }

    return false;
  }

  function handleDragEnd(e) {
    const favoriteCards = document.querySelectorAll('.favorite-card');
    favoriteCards.forEach(card => {
      card.classList.remove('dragging', 'drag-over', 'drop-target');
    });
  }

  function createLocationNameDiv(data, timestamp, displaySource = false) {
    const locationNameDiv = document.createElement('div');
    locationNameDiv.className = 'location-name';
    if (data.name.startsWith('리조트_')) {
      const locationName = data.name.replace('리조트_', '');
      locationNameDiv.textContent = getWeatherLocationName(locationName);
    } else if (data.id) {
      locationNameDiv.textContent = getResortName(data);
    } else {
      locationNameDiv.textContent = getWeatherLocationName(data.name);
    }

    if (timestamp) {
      const { month, day, hours, minutes } = weatherTimeParts(timestamp);

      const timeSpan = document.createElement('span');
      timeSpan.className = 'weather-update-time';
      timeSpan.textContent = t('weather.updateTime', { month, day, hours, minutes });
      if (displaySource) {
        if (data.name.startsWith('리조트_')) {
          timeSpan.textContent += ` (${t('weather.resortProvided')})`;
        } else {
          timeSpan.textContent += ` (${t('weather.kmaProvided')})`;
        }
      }
      if (isWeatherStale({ time: timestamp })) timeSpan.textContent += `, ${t('weather.stale')}`;
      locationNameDiv.appendChild(timeSpan);
    }

    return locationNameDiv;
  }

  function createWeatherDataDiv(data) {
    const weatherDataDiv = document.createElement('div');
    weatherDataDiv.className = 'weather-data';

    class WeatherMetric {
      constructor(className, iconClass, value, unit, decimals = 1) {
        this.span = document.createElement('span');
        this.span.className = className;

        const icon = document.createElement('i');
        icon.className = iconClass;
        this.span.appendChild(icon);

        const formattedValue = Number(value).toFixed(decimals);
        this.span.appendChild(document.createTextNode(`${formattedValue}${unit}`));

        return this.span;
      }
    }

    const metrics = [
      ['temperature', 'temperature', 'bi bi-thermometer-half', '°C', 1],
      ['humidity', 'humidity', 'bi bi-moisture', '%', 0],
      ['wind_speed', 'wind-speed', 'bi bi-wind', 'm/s', 1],
      ['rainfall', 'rainfall', 'bi bi-droplet-fill', 'mm', 1],
      ['snowfall_3hr', 'snowfall', 'bi bi-snow', 'cm', 1]
    ];
    const append = (span) => {
      if (weatherDataDiv.childNodes.length) weatherDataDiv.appendChild(document.createTextNode(' '));
      weatherDataDiv.appendChild(span);
    };
    for (const [field, className, icon, unit, decimals] of metrics) {
      if (data[field] === null) continue;
      const span = new WeatherMetric(className, icon, data[field], unit, decimals);
      if (field === 'humidity') span.title = t('weather.humidity');
      append(span);
      if (field === 'humidity') {
        const wetBulb = createWetBulbSpan(data);
        if (wetBulb) append(wetBulb);
      }
    }

    return weatherDataDiv;
  }

  // Snowmaking depends on the wet-bulb temperature, which humidity alone does not tell.
  function createWetBulbSpan(data) {
    const wetBulb = wetBulbTemperature(data.temperature, data.humidity);
    if (wetBulb === null) return null;
    const span = document.createElement('span');
    span.className = 'wet-bulb';
    span.title = t('weather.wetBulb');
    const icon = document.createElement('i');
    icon.className = 'bi bi-thermometer-snow';
    span.append(icon, `${t('weather.wetBulbShort')} ${wetBulb.toFixed(1)}°C`);
    // A small check marks conditions cold and dry enough; the tooltip and screen readers say what it means.
    // Outdated observations get no mark.
    if (canMakeSnow(wetBulb) && !isWeatherStale(data)) {
      const mark = document.createElement('i');
      mark.className = 'bi bi-check-lg snowmaking-ok';
      mark.setAttribute('aria-hidden', 'true');
      const label = document.createElement('span');
      label.className = 'visually-hidden';
      label.textContent = t('weather.snowmakingOk');
      span.title = `${t('weather.wetBulb')} (${t('weather.snowmakingOk')})`;
      span.append(mark, label);
    }
    return span;
  }

  function createSnowmakingHint() {
    const hint = document.createElement('p');
    hint.className = 'weather-hint';
    hint.textContent = t('weather.snowmakingHint');
    return hint;
  }

  // Main-page weather cards open the resort page when available, falling back to its official homepage.
  function createWeatherCardWrapper(resort) {
    const hasResortPage = (resort.links || resort.webcams || []).length > 0 || Boolean(resort.is_north_korea) || Boolean(resort.closed) || Boolean(resort.coordinates?.length);
    if (hasResortPage) {
      const wrapper = document.createElement('a');
      wrapper.className = 'weather-info-wrapper weather-info-link';
      wrapper.href = `#${resort.id}`;
      return wrapper;
    }
    const wrapper = document.createElement(resort.homepage ? 'a' : 'div');
    wrapper.className = 'weather-info-wrapper';
    if (resort.homepage) {
      wrapper.classList.add('weather-info-link');
      wrapper.href = resort.homepage;
      wrapper.target = '_blank';
      wrapper.rel = 'noopener noreferrer';
      wrapper.title = t('weather.openHomepage', { name: getResortName(resort) });
    }
    return wrapper;
  }

  function updateWeatherNotice() {
    const notice = document.getElementById('weatherNotice');
    if (!notice) return;
    // A browser may hold the previous weather-data.mjs for up to ten minutes after a deploy.
    const since = weatherOutageSince?.(weatherData);
    notice.hidden = !since;
    if (since) notice.innerHTML = t('weather.outageNotice', weatherTimeParts(since));
  }

  function updateAllResortsWeather() {
    if (!weatherData || weatherData.length === 0) return;
    updateWeatherNotice();
    if (!data || data.length === 0) return;

    const defaultMessage = document.getElementById('default-message');
    if (!defaultMessage) return;

    const existingWeatherOverview = defaultMessage.querySelector('.all-resorts-weather');
    if (existingWeatherOverview) existingWeatherOverview.remove();

    const allResortsWeatherContainer = document.createElement('div');
    allResortsWeatherContainer.className = 'all-resorts-weather';
    allResortsWeatherContainer.innerHTML = `<h3>${t('weather.allResortsTitle')} <span style="font-size: 0.6em; font-weight: normal; color: #999; margin-left: 6px;">${t('weather.kmaData')}</span></h3>`;

    allResortsWeatherContainer.appendChild(createSnowmakingHint());

    const weatherGrid = document.createElement('div');
    weatherGrid.className = 'weather-container';
    allResortsWeatherContainer.appendChild(weatherGrid);

    data.forEach(resort => {
      const resortName = resort.name;
      const baseAreaWeather = weatherData.find(w => w.resort === resortName && w.name === '스키하우스');

      if (baseAreaWeather && baseAreaWeather.data && baseAreaWeather.data.length > 0) {
        const wrapper = createWeatherCardWrapper(resort);

        const weatherInfo = document.createElement('div');
        weatherInfo.className = 'weather-info';

        const mostRecent = latestWeather(baseAreaWeather);
        if (!mostRecent) return;

        const locationNameDiv = createLocationNameDiv(resort, mostRecent.time, false);
        const weatherDataDiv = createWeatherDataDiv(mostRecent);

        weatherInfo.appendChild(locationNameDiv);
        weatherInfo.appendChild(weatherDataDiv);

        wrapper.appendChild(weatherInfo);
        weatherGrid.appendChild(wrapper);
      }
    });

    if (weatherGrid.children.length > 0) {
      const favoritesContainer = defaultMessage.querySelector('#favorites-container');
      if (favoritesContainer) {
        favoritesContainer.after(allResortsWeatherContainer);
      } else {
        defaultMessage.appendChild(allResortsWeatherContainer);
      }
    }

    const resortProvidedWeatherTitle = document.createElement('h3');
    resortProvidedWeatherTitle.style.marginTop = '16px';
    resortProvidedWeatherTitle.textContent = t('weather.allResortsTitle');
    const resortProvidedWeatherSpan = document.createElement('span');
    resortProvidedWeatherSpan.textContent = t('weather.resortData');
    resortProvidedWeatherSpan.style.fontSize = '0.6em';
    resortProvidedWeatherSpan.style.fontWeight = 'normal';
    resortProvidedWeatherSpan.style.color = '#999';
    resortProvidedWeatherSpan.style.marginLeft = '6px';
    resortProvidedWeatherTitle.appendChild(resortProvidedWeatherSpan);
    allResortsWeatherContainer.appendChild(resortProvidedWeatherTitle);

    const resortProvidedWeatherGrid = document.createElement('div');
    resortProvidedWeatherGrid.className = 'weather-container';
    allResortsWeatherContainer.appendChild(resortProvidedWeatherGrid);

    data.forEach(resort => {
      const resortName = resort.name;
      const baseAreaWeathers = weatherData.filter(w => w.resort === resortName && w.name.startsWith('리조트_'));

      baseAreaWeathers.forEach(baseAreaWeather => {
        if (baseAreaWeather && baseAreaWeather.data && baseAreaWeather.data.length > 0) {
          const wrapper = createWeatherCardWrapper(resort);

          const weatherInfo = document.createElement('div');
          weatherInfo.className = 'weather-info';

          const mostRecent = latestWeather(baseAreaWeather);
          if (!mostRecent) return;

          const locationNameDiv = createLocationNameDiv(resort, mostRecent.time, false);
          const weatherDataDiv = createWeatherDataDiv(mostRecent);

          weatherInfo.appendChild(locationNameDiv);
          weatherInfo.appendChild(weatherDataDiv);

          wrapper.appendChild(weatherInfo);
          resortProvidedWeatherGrid.appendChild(wrapper);
        }
      });
    });

    if (resortProvidedWeatherGrid.children.length > 0) {
      const favoritesContainer = defaultMessage.querySelector('#favorites-container');
      if (favoritesContainer) {
        favoritesContainer.after(allResortsWeatherContainer);
      } else {
        defaultMessage.appendChild(allResortsWeatherContainer);
      }
    }
  }

  function hideAllSubmenus() {
    document.querySelectorAll('.submenu').forEach(submenu => {
      submenu.classList.remove('active');
    });
    document.querySelectorAll('.menu-item[data-has-submenu="true"]').forEach(item => {
      item.classList.remove('active');
    });
    document.querySelectorAll('.dropdown-toggle').forEach(toggle => {
      toggle.innerHTML = '<i class="bi bi-chevron-down"></i>';
    });
  }

  function updateUrlHash(resort, webcam) {
    const currentHash = window.location.hash.substring(1);
    const newHash = webcam ? `${resort}/${webcam}` : resort;

    if (currentHash === newHash) return;

    const url = new URL(window.location);
    url.hash = newHash;
    history.pushState(null, '', url);
    updatePageTitle(resort, webcam);
  }

  function updatePageTitle(resortId, webcamId) {
    if (!resortId) {
      document.title = basicTitle;
      return;
    }

    const resort = data.find(r => r.id === resortId);
    if (!resort) {
      document.title = basicTitle;
      return;
    }

    if (webcamId !== undefined && webcamId !== null) {
      const webcamIndex = parseInt(webcamId);
      const webcams = resort.links || resort.webcams || [];

      if (!isNaN(webcamIndex) && webcams[webcamIndex]) {
        const webcamName = getWebcamName(resort, webcamIndex, webcams[webcamIndex].name);
        document.title = `${basicTitle} - ${webcamName} - ${getResortName(resort)}`;
      } else {
        document.title = `${basicTitle} - ${getResortName(resort)}`;
      }
    } else {
      document.title = `${basicTitle} - ${getResortName(resort)}`;
    }
  }

  function disposeAllPlayers() {
    // Leaving the resort page also releases the map's WebGL context; the card remounts it on return.
    closeSlopeMap();
    if (activePlayers && activePlayers.length > 0) {
      activePlayers.forEach(player => {
        if (player && typeof player.dispose === 'function') {
          player.dispose();
        }
      });
      activePlayers = [];
    }
  }

  function updateWeatherDisplay(resortId) {
    if (!weatherData || weatherData.length === 0) return;

    const resort = data.find(r => r.id === resortId);
    if (!resort) return;

    const resortName = resort.name;
    const resortWeather = weatherData.filter(w => w.resort === resortName);

    if (resortWeather.length === 0) return;

    const sections = document.querySelectorAll(`.content-section[id^="${resortId}"]`);

    sections.forEach(section => {
      const existingWeather = section.querySelector('.weather-container');
      if (existingWeather) existingWeather.remove();

      const weatherContainer = document.createElement('div');
      weatherContainer.className = 'weather-container';

      resortWeather.forEach(locationData => {
        if (!locationData || !locationData.data || locationData.data.length === 0) return;

        const mostRecent = latestWeather(locationData);
        if (!mostRecent) return;

        const weatherInfoWrapper = document.createElement('div');
        weatherInfoWrapper.className = 'weather-info-wrapper';

        const weatherInfo = document.createElement('div');
        weatherInfo.className = 'weather-info';

        const locationNameDiv = createLocationNameDiv(locationData, mostRecent.time, true);
        const weatherDataDiv = createWeatherDataDiv(mostRecent);

        weatherInfo.appendChild(locationNameDiv);
        weatherInfo.appendChild(weatherDataDiv);

        weatherInfoWrapper.appendChild(weatherInfo);
        weatherContainer.appendChild(weatherInfoWrapper);
      });
      if (weatherContainer.querySelector('.wet-bulb')) weatherContainer.appendChild(createSnowmakingHint());

      const videosGrid = section.querySelector('.videos-grid');
      const videoContainer = section.querySelector('.video-container');

      if (videosGrid) {
        videosGrid.after(weatherContainer);
      } else if (videoContainer) {
        videoContainer.after(weatherContainer);
      } else {
        // Pages without cameras keep the map above the weather on every refresh.
        const anchor = section.querySelector('.slope-map-card') || section.querySelector('.resort-info-links') || section.querySelector('h2');
        if (anchor) {
          anchor.after(weatherContainer);
        } else {
          section.appendChild(weatherContainer);
        }
      }
    });
  }

  function handleHashChange() {
    const hash = window.location.hash.substring(1);
    if (!hash) {
      closeQuadView(false);
      document.querySelectorAll('.content-section').forEach(section => {
        section.classList.remove('active');
      });
      const defaultMessage = document.getElementById('default-message');
      defaultMessage.classList.add('active');
      defaultMessage.style.display = 'block';
      updateFavoritesDisplay();
      document.title = basicTitle;
      return;
    }

    if (window.processingHashChange) return;
    window.processingHashChange = true;

    try {
      if (hash === 'quad') {
        openQuadView(false);
        document.title = `${basicTitle} - 4분할 모드`;
        return;
      }

      closeQuadView(false);

      if (hash === 'misc') {
        const defaultMessage = document.getElementById('default-message');
        defaultMessage.classList.remove('active');
        defaultMessage.style.display = 'none';

        document.querySelectorAll('.menu-item').forEach(mi => mi.classList.remove('active'));
        const miscMenuItem = document.querySelector('.menu-item[data-target="misc"]');
        if (miscMenuItem) {
          miscMenuItem.classList.add('active');
        }

        hideAllSubmenus();
        disposeAllPlayers();

        document.querySelectorAll('.content-section').forEach(section => {
          section.classList.remove('active');
        });

        const miscSection = document.getElementById('misc');
        if (miscSection) {
          miscSection.classList.add('active');
        }

        document.title = `${basicTitle} - ${t('nav.usefulFeatures')}`;
        return;
      }

      if (hash.startsWith('misc/')) {
        const defaultMessage = document.getElementById('default-message');
        defaultMessage.classList.remove('active');
        defaultMessage.style.display = 'none';

        document.querySelectorAll('.menu-item').forEach(mi => mi.classList.remove('active'));
        const miscMenuItem = document.querySelector('.menu-item[data-target="misc"]');
        if (miscMenuItem) {
          miscMenuItem.classList.add('active');
        }

        const submenu = document.getElementById('misc-submenu');
        if (submenu) {
          submenu.classList.add('active');

          const dropdownToggle = miscMenuItem.querySelector('.dropdown-toggle');
          if (dropdownToggle) {
            dropdownToggle.innerHTML = '<i class="bi bi-chevron-up"></i>';
          }
        }

        const submenuPart = hash.split('/')[1];
        if (submenuPart === 'forecast') {
          document.querySelectorAll('.submenu-item').forEach(item => {
            item.classList.remove('active');
          });

          const forecastSubmenuItem = document.querySelector('.submenu-item[data-target="misc-forecast"]');
          if (forecastSubmenuItem) {
            forecastSubmenuItem.classList.add('active');
          }

          document.querySelectorAll('.content-section').forEach(section => {
            section.classList.remove('active');
          });

          const forecastSection = document.getElementById('misc-forecast');
          if (forecastSection) {
            forecastSection.classList.add('active');
          }

          document.title = `${basicTitle} - ${t('nav.forecast')}`;
          updateAllResortsWeather();
          loadForecastCharts();
          closeSidebar();
        }

        return;
      }

      const parts = hash.split('/');
      const resortId = parts[0];
      const webcamId = parts[1];

      updatePageTitle(resortId, webcamId);

      const defaultMessage = document.getElementById('default-message');
      defaultMessage.classList.remove('active');
      defaultMessage.style.display = 'none';

      const resortMenuItem = document.querySelector(`.menu-item[data-target="${resortId}"]`);
      const groupedResortItem = !resortMenuItem ? document.querySelector(`.submenu-item[data-resort-target="${resortId}"]`) : null;
      if (groupedResortItem) {
        document.querySelectorAll('.menu-item').forEach(mi => mi.classList.remove('active'));
        document.querySelectorAll('.submenu-item').forEach(smi => smi.classList.remove('active'));
        hideAllSubmenus();
        disposeAllPlayers();
        document.querySelectorAll('.content-section').forEach(section => {
          section.classList.remove('active');
        });
        const parentSubmenu = groupedResortItem.closest('.submenu');
        const parentMenuItem = parentSubmenu?.parentElement?.querySelector('.menu-item');
        if (parentSubmenu) parentSubmenu.classList.add('active');
        if (parentMenuItem) {
          parentMenuItem.classList.add('active');
          const toggle = parentMenuItem.querySelector('.dropdown-toggle');
          if (toggle) toggle.innerHTML = '<i class="bi bi-chevron-up"></i>';
        }
        groupedResortItem.classList.add('active');
        const targetSection = document.getElementById(resortId);
        if (targetSection) {
          targetSection.classList.add('active');
          renderSlopeMapCard(resortId);
        }
        if (weatherData && weatherData.length > 0) {
          updateWeatherDisplay(resortId);
        } else {
          fetch('weather.json?v=' + new Date().getTime())
            .then(response => (response.ok ? response.json() : null))
            .then(loaded => {
              if (loaded) {
                weatherData = loaded;
                updateWeatherDisplay(resortId);
              }
            })
            .catch(error => console.error('Error loading weather data:', error));
        }
      } else if (resortMenuItem) {
        document.querySelectorAll('.menu-item').forEach(mi => mi.classList.remove('active'));
        resortMenuItem.classList.add('active');

        hideAllSubmenus();

        resortMenuItem.classList.add('active');

        disposeAllPlayers();

        document.querySelectorAll('.content-section').forEach(section => {
          section.classList.remove('active');
        });

        const hasSubmenu = resortMenuItem.getAttribute('data-has-submenu') === 'true';
        if (hasSubmenu) {
          const submenu = document.getElementById(`${resortId}-submenu`);
          if (submenu) {
            submenu.classList.add('active');
          }

          if (webcamId) {
            const webcamIndex = parseInt(webcamId);
            if (!isNaN(webcamIndex)) {
              const webcamItem = document.querySelector(`#${resortId}-submenu .submenu-item[data-webcam-index="${webcamIndex}"]`);
              if (webcamItem) {
                document.querySelectorAll('.submenu-item').forEach(item => {
                  item.classList.remove('active');
                });
                webcamItem.classList.add('active');

                const targetSection = document.getElementById(webcamItem.getAttribute('data-target'));
                if (targetSection) {
                  targetSection.classList.add('active');

                  const videoContainer = targetSection.querySelector('.video-container');
                  if (videoContainer) {
                    const resort = data.find(r => r.id === resortId);
                    if (resort) {
                      const webcams = resort.links || resort.webcams || [];
                      if (webcams[webcamIndex]) {
                        const webcam = webcams[webcamIndex];
                        const videoUrl = webcam.video || webcam.link;
                        if (videoUrl) {
                          const offline = isOfflineWebcam(webcam);
                          const player = createVideoPlayer(videoUrl, videoContainer, `${resortId}-${webcamIndex}`, webcam.video_type, offline ? false : null);
                          if (player) activePlayers.push(player);

                          addBookmarkButton(
                            videoContainer,
                            resortId,
                            webcamIndex,
                            getWebcamName(resort, webcamIndex, webcams[webcamIndex].name),
                            videoUrl,
                            webcams[webcamIndex].video_type
                          );
                          addTimelapseButton(videoContainer, resort, webcamIndex);

                          updateWeatherDisplay(resortId);
                        } else {
                          videoContainer.innerHTML = '<div class="error-message">No video stream available</div>';
                        }
                      } else {
                        videoContainer.innerHTML = '<div class="error-message">No video stream available</div>';
                      }
                    }
                  }
                }
              }
            }
          } else {
            document.querySelectorAll('.submenu-item').forEach(smi => smi.classList.remove('active'));
            const mainSection = document.getElementById(`${resortId}-main`);
            if (mainSection) {
              mainSection.classList.add('active');

              loadAllWebcams(resortId);
            }
          }

          const dropdownToggle = resortMenuItem.querySelector('.dropdown-toggle');
          if (dropdownToggle) {
            dropdownToggle.innerHTML = '<i class="bi bi-chevron-up"></i>';
          }
        } else {
          const targetSection = document.getElementById(resortId);
          if (targetSection) {
            targetSection.classList.add('active');
            renderSlopeMapCard(resortId);
          }
        }

        if (weatherData && weatherData.length > 0) {
          updateWeatherDisplay(resortId);
        } else {
          fetch('weather.json?v=' + new Date().getTime())
            .then(response => {
              if (!response.ok) {
                console.warn('Weather data not available');
                return null;
              }
              return response.json();
            })
            .then(data => {
              if (data) {
                weatherData = data;
                console.log('Weather data loaded:', weatherData.length, 'locations');
                updateWeatherDisplay(resortId);
              }
            })
            .catch(error => {
              console.error('Error loading weather data:', error);
            });
        }
      }
    } finally {
      setTimeout(() => {
        window.processingHashChange = false;
        updateFavoriteButtons();
        manageVideoPlayback();
      }, 100);
    }
  }

  // The relay lists Vivaldi channels that have sent nothing for a while; their tiles go to the end of the resort grid.
  let offlineVivaldi = new Set();
  let vivaldiStatusReady = Promise.resolve();
  function loadVivaldiStatus() {
    const base = window.location.hostname === 'hletrd.github.io' ? 'https://ski.atik.kr' : '';
    const request = fetch(`${base}/relay/vivaldi/status`)
      .then(response => response.ok ? response.json() : null)
      .then(status => {
        if (status && Array.isArray(status.offline)) offlineVivaldi = new Set(status.offline);
      })
      .catch(() => {});
    return Promise.race([request, new Promise(resolve => setTimeout(resolve, 1000))]);
  }

  function isOfflineVivaldi(webcam) {
    if (webcam.video_type !== 'vivaldi') return false;
    const [channel, serial] = String(webcam.video || '').split(':');
    return offlineVivaldi.has(`${serial}:${channel}`);
  }

  function isOfflineWebcam(webcam) {
    return Boolean(webcam?.offline || isOfflineVivaldi(webcam));
  }

  function orderedWebcamIndices(webcams) {
    return webcams.map((_, index) => index)
      .sort((a, b) => (Number(isOfflineWebcam(webcams[a])) - Number(isOfflineWebcam(webcams[b]))) || (a - b));
  }

  // Slope and lift status scraped from the resorts' official pages every ten minutes (slope-status.json).
  // Names come from third-party pages, so everything is set with textContent.
  let slopeStatus = null;
  const visibleStatus = status => (isStatusVisible(status) ? status : undefined);

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function statusList(entries, kind, hours, inGrooming) {
    const list = element('ul', `slope-status-list slope-status-${kind}`);
    sortStatusItems(entries).forEach(({ item: entry }) => {
      const isGrooming = Boolean(entry.grooming || (inGrooming && entry.open));
      const row = element('li', isGrooming ? 'is-grooming' : entry.open ? 'is-open' : 'is-closed');
      row.appendChild(element('span', 'slope-status-dot'));
      row.appendChild(element('span', 'slope-status-name', itemDisplayName(entry)));
      if (entry.level) row.appendChild(element('span', `slope-level slope-level-${levelClass(entry.level)}`, entry.level));
      if (isGrooming) row.appendChild(element('span', 'slope-status-grooming', t('slopeStatus.groomingNow')));
      const sessions = SLOPE_SESSIONS.filter(key => entry.sessions && entry.sessions[key]);
      if (sessions.length) {
        row.appendChild(element('span', 'slope-status-sessions', sessions.map(key => {
          const label = t(`slopeStatus.sessions.${key}`);
          const range = hours?.[key];
          return range ? `${label} ${range}` : label;
        }).join(', ')));
      }
      if (entry.note) row.appendChild(element('span', 'slope-status-note', entry.note));
      list.appendChild(row);
    });
    return list;
  }

  function renderSlopeStatus(resortId) {
    const section = document.getElementById(`${resortId}-main`);
    if (!section) return;
    section.querySelector('.slope-status')?.remove();
    const entry = slopeStatus?.resorts?.[resortId];
    const resort = data.find(r => r.id === resortId);
    if (!isStatusVisible(entry)) return;

    const slopes = entry.slopes;
    const lifts = Array.isArray(entry.lifts) ? entry.lifts : [];
    const openSlopes = slopes.filter(slope => slope.open).length;
    const phase = currentOperatingPhase(entry);
    const slots = scheduleSlots(entry);
    const inGrooming = phase?.kind === 'grooming';

    const details = element('details', 'slope-status');
    try { details.open = localStorage.getItem('slopeStatusOpen') === '1'; } catch (_) {}
    details.addEventListener('toggle', () => { try { localStorage.setItem('slopeStatusOpen', details.open ? '1' : '0'); } catch (_) {} });

    const summary = element('summary', 'slope-status-summary');
    const count = element('span', 'slope-status-count');
    count.appendChild(element('strong', openSlopes ? 'has-open' : '', String(openSlopes)));
    count.appendChild(document.createTextNode(t('slopeStatus.slopesOpen', { total: slopes.length })));
    summary.appendChild(count);
    if (lifts.length) summary.appendChild(element('span', 'slope-status-meta', t('slopeStatus.liftsOpen', { open: lifts.filter(lift => lift.open).length, total: lifts.length })));
    if (phase) {
      const label = phase.kind === 'grooming' ? t('slopeStatus.groomingNow') : t(`slopeStatus.sessions.${phase.slot}`);
      summary.appendChild(element('span', `slope-status-phase ${phase.kind === 'grooming' ? 'is-grooming' : 'is-open'}`, `${label} ${phase.range}`));
    }
    const time = formatStatusTime(entry.updatedAt);
    const meta = entry.scheduled ? t('slopeStatus.scheduled') : time ? t('slopeStatus.asOf', { time }) : '';
    if (meta) summary.appendChild(element('span', 'slope-status-meta', meta));
    if (entry.ok === false) summary.appendChild(element('span', 'slope-status-stale', t('slopeStatus.stale')));
    details.appendChild(summary);

    const body = element('div', 'slope-status-body');
    if (slots.length) {
      const hoursBar = element('div', 'slope-status-hours');
      hoursBar.setAttribute('aria-label', t('slopeStatus.hours'));
      slots.forEach(slot => {
        const cls = `slope-hours-chip${slot.grooming ? ' is-grooming' : ''}${slot.active ? ' is-active' : ''}${!slot.hasOpen ? ' is-closed' : ''}`;
        const chip = element('span', cls);
        chip.appendChild(element('span', 'slope-hours-label', t(`slopeStatus.sessions.${slot.key}`)));
        chip.appendChild(element('span', 'slope-hours-range', slot.range));
        hoursBar.appendChild(chip);
      });
      body.appendChild(hoursBar);
    }
    body.appendChild(element('h4', 'slope-status-heading', t('slopeStatus.slopes')));
    body.appendChild(statusList(slopes, 'slopes', entry.hours, inGrooming));
    if (lifts.length) {
      body.appendChild(element('h4', 'slope-status-heading', t('slopeStatus.lifts')));
      body.appendChild(statusList(lifts, 'lifts', entry.hours, inGrooming));
    }
    if (entry.note) body.appendChild(element('p', 'slope-status-notice', entry.note));
    if (resort?.status) {
      const link = element('a', 'slope-status-source', t('slopeStatus.official'));
      link.href = resort.status;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      body.appendChild(link);
    }
    body.appendChild(element('p', 'slope-status-disclaimer', t('slopeStatus.disclaimer')));
    details.appendChild(body);

    const title = section.querySelector('.resort-info-links') || section.querySelector('h2');
    if (title) title.after(details);
    else section.prepend(details);
  }

  // Slope maps (slope-map.mjs, data in maps/) load only when a visitor opens the card. Each mount gets its own
  // element and AbortController, so closing the card or leaving the page tears it down even mid-load.
  let slopeMapIndex = null;
  let slopeMap = null;

  function loadSlopeMapIndex() {
    if (!slopeMapIndex) {
      slopeMapIndex = Promise.all([
        fetch('maps/index.json').then(response => (response.ok ? response.json() : {})),
        fetch('maps/aliases.json').then(response => (response.ok ? response.json() : {})).catch(() => ({})),
      ]).then(([index, aliases]) => ({ index, aliases })).catch(() => ({ index: {}, aliases: {} }));
    }
    return slopeMapIndex;
  }

  function closeSlopeMap() {
    if (!slopeMap) return;
    slopeMap.controller.abort();
    slopeMap.element.remove();
    slopeMap = null;
  }

  function withSlopeMap(action) {
    slopeMap?.view.then(view => view && action(view)).catch(() => {});
  }

  async function renderSlopeMapCard(resortId) {
    const section = document.getElementById(`${resortId}-main`) || document.getElementById(resortId);
    if (!section) return;
    const { index, aliases } = await loadSlopeMapIndex();
    section.querySelector('.slope-map-card')?.remove();
    // A late call for a resort the visitor already left must not close the map they are looking at now.
    if (location.hash.slice(1).split('/')[0] !== resortId) return;
    closeSlopeMap();
    if (!index[resortId]) return;

    const card = element('details', 'slope-map-card');
    const summary = element('summary', 'slope-map-summary');
    summary.appendChild(element('span', 'slope-map-title', t('slopeMap.title')));
    summary.appendChild(element('span', 'slope-status-meta', t('slopeMap.subtitle')));
    const bookmark = element('button', 'slope-map-bookmark');
    bookmark.type = 'button';
    const showBookmark = () => {
      const saved = resortBookmarks().includes(resortId);
      bookmark.innerHTML = `<i class="bi bi-bookmark${saved ? '-fill' : ''}"></i>`;
      bookmark.setAttribute('aria-pressed', String(saved));
    };
    bookmark.title = t('slopeMap.bookmark');
    bookmark.setAttribute('aria-label', t('slopeMap.bookmark'));
    bookmark.addEventListener('click', event => {
      event.preventDefault();   // The button sits in the card's summary, which would open the card.
      toggleResortBookmark(resortId);
    });
    addEventListener(BOOKMARKS_CHANGED, function update() {
      if (card.isConnected) showBookmark(); else removeEventListener(BOOKMARKS_CHANGED, update);
    });
    showBookmark();
    summary.appendChild(bookmark);
    card.appendChild(summary);
    const holder = element('div', 'slope-map');
    card.appendChild(holder);

    const open = () => {
      if (slopeMap) return;
      const mount = element('div', 'slope-map-mount');
      mount.appendChild(element('div', 'slope-map-message', t('slopeMap.loading')));
      holder.replaceChildren(mount);
      const controller = new AbortController();
      const entry = { controller, element: mount, view: null };
      slopeMap = entry;
      entry.view = Promise.all([import('./slope-map.mjs'), import('./slope-map-text.mjs')])
        .then(([{ mountSlopeMap }, { slopeMapText }]) => mountSlopeMap(mount, {
          id: resortId,
          title: getResortName(data.find(resort => resort.id === resortId)),
          status: visibleStatus(slopeStatus?.resorts?.[resortId]),
          aliases: aliases[resortId] || {},
          language: i18n.getLanguage(),
          dark: !document.body.classList.contains('light-mode'),
          signal: controller.signal,
          standaloneUrl: `slope-map.html?resort=${resortId}`,
          text: slopeMapText(t),
        }))
        .catch(error => {
          console.warn('Slope map failed:', error);
          if (!controller.signal.aborted) mount.replaceChildren(element('div', 'slope-map-message', t('slopeMap.failed')));
          // Only this mount's own failure may release the slot; a newer mount keeps it.
          if (slopeMap === entry) slopeMap = null;
          return null;
        });
    };
    card.addEventListener('toggle', () => {
      try { localStorage.setItem('slopeMapOpen', card.open ? '1' : '0'); } catch (_) {}
      if (card.open) open();
      else closeSlopeMap();
    });

    const anchor = section.querySelector('.slope-status') || section.querySelector('.resort-info-links') || section.querySelector('h2');
    if (anchor) anchor.after(card);
    else section.prepend(card);
    try { if (localStorage.getItem('slopeMapOpen') === '1') card.open = true; } catch (_) {}
  }

  // The map follows the site's theme.
  new MutationObserver(() => {
    withSlopeMap(view => view.setDark(!document.body.classList.contains('light-mode')));
  }).observe(document.body, { attributes: true, attributeFilter: ['class'] });

  async function refreshSlopeStatus() {
    if (document.hidden && slopeStatus) return;
    try {
      const response = await fetch(`slope-status.json?v=${Date.now()}`, { cache: 'no-store' });
      if (!response.ok) return;
      const next = await response.json();
      if (!next || typeof next.resorts !== 'object') return;
      slopeStatus = next;
      const resortId = location.hash.slice(1).split('/')[0];
      if (resortId) {
        renderSlopeStatus(resortId);
        // The status panel was re-inserted under the title, so the map card moves back below it.
        const card = document.querySelector(`#${resortId}-main .slope-map-card`);
        const panel = document.querySelector(`#${resortId}-main .slope-status`);
        if (card && panel) panel.after(card);
        withSlopeMap(view => view.update(visibleStatus(next.resorts?.[resortId])));
      }
    } catch (error) { console.warn('Slope status refresh failed:', error); }
  }

  function loadAllWebcams(resortId) {
    const resort = data.find(r => r.id === resortId);
    if (!resort) return;

    const webcams = resort.links || resort.webcams || [];
    if (webcams.length === 0) return;

    const mainSection = document.getElementById(`${resortId}-main`);
    if (!mainSection) return;

    let videosGrid = mainSection.querySelector('.videos-grid');
    if (!videosGrid) {
      videosGrid = document.createElement('div');
      videosGrid.className = 'videos-grid';

      const title = mainSection.querySelector('.resort-info-links') || mainSection.querySelector('h2');
      if (title) {
        title.after(videosGrid);
      } else {
        mainSection.appendChild(videosGrid);
      }
    }

    videosGrid.innerHTML = '';
    renderSlopeStatus(resortId);
    renderSlopeMapCard(resortId);

    // Offline cameras keep their index, so links and favorites still point at them.
    orderedWebcamIndices(webcams).forEach(index => {
      const webcam = webcams[index];
      const videoUrl = webcam.video || webcam.link;
      if (!videoUrl) return;

      const offline = isOfflineWebcam(webcam);
      const videoCard = document.createElement('div');
      videoCard.className = offline ? 'video-card is-offline' : 'video-card';

      const cardTitle = document.createElement('h3');
      cardTitle.textContent = getWebcamName(resort, index, webcam.name);
      cardTitle.className = 'cursor-pointer';
      if (offline) {
        const badge = document.createElement('span');
        badge.className = 'webcam-offline-badge';
        badge.textContent = t('camera.offlineBadge');
        cardTitle.appendChild(badge);
      }
      cardTitle.addEventListener('click', function () {
        const submenuItem = document.querySelector(`#${resortId}-submenu .submenu-item[data-webcam-index="${index}"]`);
        if (submenuItem) {
          submenuItem.click();
        }
      });
      videoCard.appendChild(cardTitle);

      const videoContainer = document.createElement('div');
      videoContainer.className = 'video-container';
      videoCard.appendChild(videoContainer);

      videosGrid.appendChild(videoCard);

      const player = createVideoPlayer(videoUrl, videoContainer, `${resortId}-grid-${index}`, webcam.video_type, gridAutoplay(offline, webcam.video_type));
      if (player) activePlayers.push(player);

      addBookmarkButton(
        videoContainer,
        resortId,
        index,
        getWebcamName(resort, index, webcam.name),
        videoUrl,
        webcam.video_type
      );
      addTimelapseButton(videoContainer, resort, index);
    });

    updateFavoriteButtons();

    updateWeatherDisplay(resortId);

    setTimeout(manageVideoPlayback, 500); // Give some time for DOM to settle
  }

  // The home card loads the weather map module once it comes near the screen.
  function setupWeatherMapCard() {
    const card = document.getElementById('weather-map-card');
    const mount = document.getElementById('weather-map-home');
    if (!card || !mount || card.dataset.ready || !('DecompressionStream' in window)) return;
    card.dataset.ready = 'true';
    card.hidden = false;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      import('./weather-map.mjs').then(({ mountWeatherMap }) => mountWeatherMap(mount, {
        t, lang: i18n.getLanguage(), resorts: data, resortName: getResortName, compact: true,
        onOpen: layer => { location.href = `weather-map.html?layer=${layer}`; },
      })).catch(error => console.warn('Weather map:', error));
    }, { rootMargin: '300px' });
    observer.observe(card);
  }

  // A resort marked open_link shows each camera as a button to its official page; the stream URL stays in
  // links.json for the relay and the audit, so removing the flag brings the players back.
  function openLinkResort(resort) {
    if (!resort || !resort.open_link) return resort;
    const cameras = (resort.links || []).map(webcam => webcam.link ? { ...webcam, video: webcam.link, video_type: 'link' } : webcam);
    return { ...resort, links: cameras };
  }

  function initializeResorts(resorts) {
    data = resorts;
    populateQuadSelects();
    setupWeatherMapCard();

    sidebar.innerHTML = '<div class="site-title"><a href="./">Slopes cam</a></div>';
    const defaultContent = document.getElementById('default-message');
    const otherContent = Array.from(document.querySelectorAll('.content-section:not(#default-message)'));
    otherContent.forEach(el => el.remove());

    const miscMenuItemContainer = document.createElement('div');
    miscMenuItemContainer.className = 'menu-item-container';

    const miscMenuItem = document.createElement('div');
    miscMenuItem.className = 'menu-item';
    miscMenuItem.setAttribute('data-target', 'misc');
    miscMenuItem.setAttribute('data-has-submenu', 'true');
    miscMenuItem.textContent = t('nav.usefulFeatures');
    miscMenuItemContainer.appendChild(miscMenuItem);

    const dropdownToggle = document.createElement('span');
    dropdownToggle.className = 'dropdown-toggle';
    dropdownToggle.innerHTML = '<i class="bi bi-chevron-down"></i>';
    dropdownToggle.setAttribute('aria-label', 'Toggle submenu');
    miscMenuItem.appendChild(dropdownToggle);

    dropdownToggle.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      const submenu = miscMenuItemContainer.querySelector('.submenu');
      if (submenu) {
        const isActive = submenu.classList.contains('active');

        hideAllSubmenus();

        if (!isActive) {
          submenu.classList.add('active');
          miscMenuItem.classList.add('active');
          this.innerHTML = '<i class="bi bi-chevron-up"></i>';
        }
      }
    });

    const miscSubmenu = document.createElement('div');
    miscSubmenu.className = 'submenu';
    miscSubmenu.id = 'misc-submenu';
    miscMenuItemContainer.appendChild(miscSubmenu);

    const forecastSubmenuItem = document.createElement('div');
    forecastSubmenuItem.className = 'submenu-item';
    forecastSubmenuItem.setAttribute('data-target', 'misc-forecast');
    forecastSubmenuItem.textContent = t('nav.forecast');
    miscSubmenu.appendChild(forecastSubmenuItem);

    // The weather map has its own page, like the slope map.
    const weatherMapSubmenuItem = document.createElement('div');
    weatherMapSubmenuItem.className = 'submenu-item';
    weatherMapSubmenuItem.textContent = t('weatherMap.title');
    weatherMapSubmenuItem.addEventListener('click', () => { location.href = 'weather-map.html'; });
    miscSubmenu.appendChild(weatherMapSubmenuItem);

    const forecastSection = document.createElement('div');
    forecastSection.className = 'content-section';
    forecastSection.id = 'misc-forecast';

    const forecastTitle = document.createElement('h2');
    forecastTitle.textContent = t('nav.forecast');
    forecastTitle.className = 'inline-title';
    forecastSection.appendChild(forecastTitle);

    const forecastContent = document.createElement('div');
    forecastContent.className = 'misc-content';
    forecastContent.innerHTML = `
      <div class="forecast-container">
        <div id="forecast"></div>
      </div>
    `;
    forecastSection.appendChild(forecastContent);

    mainContent.appendChild(forecastSection);

    forecastSubmenuItem.addEventListener('click', function () {
      document.querySelectorAll('.submenu-item').forEach(item => {
        item.classList.remove('active');
      });
      this.classList.add('active');

      document.querySelectorAll('.content-section').forEach(section => {
        section.classList.remove('active');
      });

      const defaultMessage = document.getElementById('default-message');
      defaultMessage.classList.remove('active');
      defaultMessage.style.display = 'none';

      forecastSection.classList.add('active');

      window.location.hash = 'misc/forecast';
      document.title = `${basicTitle} - ${t('nav.forecast')}`;

      updateAllResortsWeather();
      loadForecastCharts();
      closeSidebar();
    });

    // TODO: 일기예보 완성 후 메뉴 활성화
    // sidebar.appendChild(miscMenuItemContainer);

    const miscSection = document.createElement('div');
    miscSection.className = 'content-section';
    miscSection.id = 'misc';

    const miscTitle = document.createElement('h2');
    miscTitle.textContent = t('nav.usefulFeatures');
    miscTitle.className = 'inline-title';
    miscSection.appendChild(miscTitle);

    const miscContent = document.createElement('div');
    miscContent.className = 'misc-content';
    miscContent.innerHTML = `
      <p>${t('nav.selectFromMenu')}</p>
    `;
    miscSection.appendChild(miscContent);

    mainContent.appendChild(miscSection);

    miscMenuItem.addEventListener('click', function (e) {
      if (e.target.classList.contains('dropdown-toggle') || e.target.closest('.dropdown-toggle')) {
        return;
      }

      document.querySelectorAll('.menu-item').forEach(mi => mi.classList.remove('active'));
      document.querySelectorAll('.submenu-item').forEach(smi => smi.classList.remove('active'));
      this.classList.add('active');

      hideAllSubmenus();
      disposeAllPlayers();

      document.querySelectorAll('.content-section').forEach(section => {
        section.classList.remove('active');
      });

      const defaultMessage = document.getElementById('default-message');
      defaultMessage.classList.remove('active');
      defaultMessage.style.display = 'none';

      const submenu = document.getElementById('misc-submenu');
      if (submenu) {
        submenu.classList.add('active');
        this.classList.add('active');

        const dropdownToggle = this.querySelector('.dropdown-toggle');
        if (dropdownToggle) {
          dropdownToggle.innerHTML = '<i class="bi bi-chevron-up"></i>';
        }
      }

      const miscSection = document.getElementById('misc');
      if (miscSection) {
        miscSection.classList.add('active');
      }

      window.location.hash = 'misc';
      document.title = `${basicTitle} - ${t('nav.usefulFeatures')}`;

      closeSidebar();
    });

    // Regions and groups hold several resorts; the icon and style set them apart from single resorts.
    const markAsGroup = (item, icon) => {
      item.classList.add('menu-group');
      const mark = element('i', `bi ${icon} menu-group-icon`);
      mark.setAttribute('aria-hidden', 'true');
      item.prepend(mark);
    };
    const groupedClosed = resorts.filter(r => r.closed);
    const groupedNorthKorea = resorts.filter(r => r.is_north_korea);
    let groupsInserted = false;

    // Official pages for dining, rentals, ski lessons and transport, shown under the resort title.
    const RESORT_INFO_LINKS = [
      ['dining', 'bi-cup-hot'],
      ['rental', 'bi-tag'],
      ['lesson', 'bi-person-arms-up'],
      ['transport', 'bi-bus-front'],
    ];

    function resortInfoLinks(resort) {
      const links = RESORT_INFO_LINKS.filter(([key]) => resort.info?.[key]);
      if (!links.length) return null;
      const nav = document.createElement('nav');
      nav.className = 'resort-info-links';
      nav.setAttribute('aria-label', t('resortInfo.label'));
      links.forEach(([key, icon]) => {
        const link = document.createElement('a');
        link.className = 'resort-info-link';
        link.href = resort.info[key];
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.innerHTML = `<i class="bi ${icon}" aria-hidden="true"></i>`;
        link.appendChild(document.createTextNode(t(`resortInfo.${key}`)));
        nav.appendChild(link);
      });
      return nav;
    }

    function buildResortSection(resort, hasSubmenu) {
      const resortId = resort.id;
      const resortDisplayName = getResortName(resort);
      const contentSection = document.createElement('div');
      contentSection.className = 'content-section';
      contentSection.id = hasSubmenu ? `${resortId}-main` : resortId;

      const contentTitle = document.createElement('h2');
      contentTitle.className = 'inline-title';
      if (resort.homepage) {
        const titleLink = document.createElement('a');
        titleLink.className = 'resort-title-link';
        titleLink.href = resort.homepage;
        titleLink.target = '_blank';
        titleLink.rel = 'noopener noreferrer';
        titleLink.title = t('weather.openHomepage');
        titleLink.textContent = resortDisplayName;
        const icon = document.createElement('i');
        icon.className = 'bi bi-box-arrow-up-right';
        icon.setAttribute('aria-hidden', 'true');
        titleLink.appendChild(icon);
        contentTitle.appendChild(titleLink);
      } else {
        contentTitle.textContent = resortDisplayName;
      }
      if (Array.isArray(resort.passes) && resort.passes.includes('X6')) {
        const badge = document.createElement('span');
        badge.className = 'resort-pass-badge resort-pass-x6';
        badge.title = t('weather.passX6Title');
        badge.setAttribute('aria-label', t('weather.passX6Title'));
        badge.innerHTML = '<i class="bi bi-ticket-perforated-fill" aria-hidden="true"></i>X6';
        contentTitle.appendChild(badge);
      }
      contentSection.appendChild(contentTitle);
      const infoLinks = resortInfoLinks(resort);
      if (infoLinks) contentSection.appendChild(infoLinks);
      mainContent.appendChild(contentSection);
      return contentSection;
    }

    function appendResortGroup(groupId, groupLabel, groupResorts, icon) {
      if (!groupResorts.length) return;
      const container = document.createElement('div');
      container.className = 'menu-item-container';
      const header = document.createElement('div');
      header.className = 'menu-item';
      header.setAttribute('data-group', groupId);
      header.setAttribute('data-has-submenu', 'true');
      header.textContent = groupLabel;
      markAsGroup(header, icon);
      const toggle = document.createElement('span');
      toggle.className = 'dropdown-toggle';
      toggle.innerHTML = '<i class="bi bi-chevron-down"></i>';
      toggle.setAttribute('aria-label', 'Toggle submenu');
      header.appendChild(toggle);
      container.appendChild(header);

      const submenu = document.createElement('div');
      submenu.className = 'submenu';
      submenu.id = `${groupId}-submenu`;
      container.appendChild(submenu);

      const toggleGroup = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const isActive = submenu.classList.contains('active');
        hideAllSubmenus();
        if (!isActive) {
          submenu.classList.add('active');
          header.classList.add('active');
          toggle.innerHTML = '<i class="bi bi-chevron-up"></i>';
        }
      };
      header.addEventListener('click', toggleGroup);
      toggle.addEventListener('click', toggleGroup);

      groupResorts.forEach(resort => {
        buildResortSection(resort, false);
        const item = document.createElement('div');
        item.className = 'submenu-item';
        item.setAttribute('data-resort-target', resort.id);
        item.textContent = getResortName(resort);
        item.addEventListener('click', function () {
          activeResort = resort.id;
          activeWebcam = null;
          updateUrlHash(resort.id);
          updatePageTitle(resort.id, null);
          document.querySelectorAll('.menu-item').forEach(mi => mi.classList.remove('active'));
          document.querySelectorAll('.submenu-item').forEach(smi => smi.classList.remove('active'));
          header.classList.add('active');
          submenu.classList.add('active');
          toggle.innerHTML = '<i class="bi bi-chevron-up"></i>';
          this.classList.add('active');
          disposeAllPlayers();
          document.querySelectorAll('.content-section').forEach(sec => sec.classList.remove('active'));
          const defaultMessage = document.getElementById('default-message');
          defaultMessage.classList.remove('active');
          defaultMessage.style.display = 'none';
          const targetSection = document.getElementById(resort.id);
          if (targetSection) {
            targetSection.classList.add('active');
            renderSlopeMapCard(resort.id);
          }
          updateWeatherDisplay(resort.id);
          closeSidebar();
        });
        submenu.appendChild(item);
      });

      sidebar.appendChild(container);
    }

    const insertGroupedMenus = () => {
      if (groupsInserted) return;
      groupsInserted = true;
      appendResortGroup('closed-resorts', t('nav.closedResorts'), groupedClosed, 'bi-shop');
      appendResortGroup('north-korea', t('nav.northKorea'), groupedNorthKorea, 'bi-geo-alt');
    };

    resorts.forEach(resort => {
      const resortId = resort.id;
      const resortDisplayName = getResortName(resort);
      const webcams = resort.links || resort.webcams || [];
      const hasSubmenu = webcams.length > 0;

      if (resort.closed || resort.is_north_korea) {
        return;
      }

      if (!resort.coordinates?.length && !groupsInserted) {
        insertGroupedMenus();
      }

      if (webcams.length === 0 && !resort.coordinates?.length) {
        return;
      }

      const menuItemContainer = document.createElement('div');
      menuItemContainer.className = 'menu-item-container';

      const menuItem = document.createElement('div');
      menuItem.className = 'menu-item';
      menuItem.setAttribute('data-target', resortId);
      if (hasSubmenu) {
        menuItem.setAttribute('data-has-submenu', 'true');
        menuItem.setAttribute('data-resort-id', resortId);
      }
      menuItem.textContent = resortDisplayName;
      if (Array.isArray(resort.passes) && resort.passes.includes('X6')) {
        const badge = document.createElement('span');
        badge.className = 'resort-pass-badge resort-pass-x6 is-compact';
        badge.title = t('weather.passX6Title');
        badge.setAttribute('aria-label', t('weather.passX6Title'));
        badge.textContent = 'X6';
        menuItem.appendChild(badge);
      }
      if (!resort.coordinates?.length) markAsGroup(menuItem, 'bi-geo-alt');
      menuItemContainer.appendChild(menuItem);

      if (hasSubmenu) {
        const dropdownToggle = document.createElement('span');
        dropdownToggle.className = 'dropdown-toggle';
        dropdownToggle.innerHTML = '<i class="bi bi-chevron-down"></i>';
        dropdownToggle.setAttribute('aria-label', 'Toggle submenu');
        menuItem.appendChild(dropdownToggle);

        dropdownToggle.addEventListener('click', function (e) {
          e.preventDefault();
          e.stopPropagation();
          const submenu = menuItemContainer.querySelector('.submenu');
          if (submenu) {
            const isActive = submenu.classList.contains('active');

            hideAllSubmenus();

            if (!isActive) {
              submenu.classList.add('active');
              menuItem.classList.add('active');
              this.innerHTML = '<i class="bi bi-chevron-up"></i>';
            }
          }
        });
      }

      sidebar.appendChild(menuItemContainer);

      buildResortSection(resort, hasSubmenu);

      if (hasSubmenu) {
        const submenu = document.createElement('div');
        submenu.className = 'submenu';
        submenu.id = `${resortId}-submenu`;
        menuItemContainer.appendChild(submenu);

        if (resort.status) {
          const statusItem = document.createElement('div');
          statusItem.className = 'submenu-item submenu-item-status';
          statusItem.innerHTML = `${t('nav.openStatus')} <i class="bi bi-box-arrow-up-right me-1"></i>`;
          submenu.appendChild(statusItem);

          statusItem.addEventListener('click', function () {
            window.open(resort.status, '_blank', 'noopener,noreferrer');
          });
        }

        orderedWebcamIndices(webcams).forEach(index => {
          const webcam = webcams[index];
          const webcamDisplayName = getWebcamName(resort, index, webcam.name);
          if (!webcamDisplayName) return;

          const offline = isOfflineWebcam(webcam);
          const submenuItem = document.createElement('div');
          submenuItem.className = offline ? 'submenu-item is-offline' : 'submenu-item';
          submenuItem.setAttribute('data-target', `${resortId}-webcam-${index}`);
          submenuItem.setAttribute('data-webcam-index', index);
          submenuItem.textContent = webcamDisplayName;
          submenu.appendChild(submenuItem);

          const webcamSection = document.createElement('div');
          webcamSection.className = 'content-section';
          webcamSection.id = `${resortId}-webcam-${index}`;

          const webcamTitle = document.createElement('h2');
          webcamTitle.textContent = webcamDisplayName;
          webcamTitle.className = 'inline-title inline-title-submenu cursor-pointer';
          webcamTitle.addEventListener('click', function () {
            const submenuItem = document.querySelector(`#${resortId}-submenu .submenu-item[data-webcam-index="${index}"]`);
            if (submenuItem) {
              submenuItem.click();
            }
          });
          webcamSection.appendChild(webcamTitle);

          const resortLabel = document.createElement(resort.homepage ? 'a' : 'span');
          resortLabel.textContent = resortDisplayName;
          resortLabel.className = 'resort-label';
          if (resort.homepage) {
            resortLabel.href = resort.homepage;
            resortLabel.target = '_blank';
            resortLabel.rel = 'noopener noreferrer';
            resortLabel.title = t('weather.openHomepage');
          }
          webcamSection.appendChild(resortLabel);

          const videoContainer = document.createElement('div');
          videoContainer.className = 'video-container';
          webcamSection.appendChild(videoContainer);

          mainContent.appendChild(webcamSection);

          submenuItem.addEventListener('click', function () {
            const webcamIndex = this.getAttribute('data-webcam-index');
            activeWebcam = webcamIndex;

            updateUrlHash(resortId, webcamIndex);
            updatePageTitle(resortId, webcamIndex);

            document.querySelectorAll('.submenu-item').forEach(item => {
              item.classList.remove('active');
            });
            this.classList.add('active');

            document.querySelectorAll('.content-section').forEach(section => {
              section.classList.remove('active');
            });

            const defaultMessage = document.getElementById('default-message');
            defaultMessage.classList.remove('active');
            defaultMessage.style.display = 'none';

            const targetSection = document.getElementById(this.getAttribute('data-target'));
            if (targetSection) {
              targetSection.classList.add('active');

              disposeAllPlayers();

              const videoContainer = targetSection.querySelector('.video-container');
              if (videoContainer && webcams[webcamIndex]) {
                const webcam = webcams[webcamIndex];
                const videoUrl = webcam.video || webcam.link;
                if (videoUrl) {
                  const offline = isOfflineWebcam(webcam);
                  const player = createVideoPlayer(videoUrl, videoContainer, `${resortId}-${webcamIndex}`, webcam.video_type, offline ? false : null);
                  if (player) activePlayers.push(player);

                  updateWeatherDisplay(resortId);
                } else {
                  videoContainer.innerHTML = '<div class="error-message">No video stream available</div>';
                }
              }
            }

            closeSidebar();
          });
        });
      }

      menuItem.addEventListener('click', function (e) {
        if (e.target.classList.contains('dropdown-toggle') || e.target.closest('.dropdown-toggle')) {
          return;
        }

        const target = this.getAttribute('data-target');
        const hasSubmenu = this.getAttribute('data-has-submenu') === 'true';
        const resortId = this.getAttribute('data-resort-id');

        if (resortId) {
          activeResort = resortId;
          activeWebcam = null;
        }

        updateUrlHash(target);
        updatePageTitle(target, null);

        document.querySelectorAll('.menu-item').forEach(mi => mi.classList.remove('active'));
        document.querySelectorAll('.submenu-item').forEach(smi => smi.classList.remove('active'));
        this.classList.add('active');

        hideAllSubmenus();

        if (hasSubmenu) {
          const submenu = document.getElementById(`${target}-submenu`);
          if (submenu) {
            submenu.classList.add('active');
            this.classList.add('active');

            const dropdownToggle = this.querySelector('.dropdown-toggle');
            if (dropdownToggle) {
              dropdownToggle.innerHTML = '<i class="bi bi-chevron-up"></i>';
            }
          }
        }

        disposeAllPlayers();

        document.querySelectorAll('.content-section').forEach(section => {
          section.classList.remove('active');
        });

        const defaultMessage = document.getElementById('default-message');
        defaultMessage.classList.remove('active');
        defaultMessage.style.display = 'none';

        if (hasSubmenu) {
          const mainSection = document.getElementById(`${target}-main`);
          if (mainSection) {
            mainSection.classList.add('active');

            loadAllWebcams(target);
          }
        } else {
          const targetSection = document.getElementById(target);
          if (targetSection) {
            targetSection.classList.add('active');
            renderSlopeMapCard(target);
          }
        }

        updateWeatherDisplay(target);

        closeSidebar();
      });
    });

    insertGroupedMenus();

    if (!window.location.hash && data.length > 0) {
      return;
    }

    // The first grid waits up to a second for the relay so dark Vivaldi channels start at the end.
    vivaldiStatusReady.then(() => {
      if (window.location.hash) {
        handleHashChange();
      }
    });
  }

  function createVideoPlayer(videoUrl, container, id, videoType, autoplayOverride = null) {
    videoUrl = videoType === 'image' ? relayImageUrl(videoUrl) : relayVideoUrl(videoUrl);
    container.innerHTML = '';

    const idParts = id.split('-');
    const resortId = idParts[0];
    let webcamIndex = parseInt(idParts[1]);

    if (idParts.length === 3 && idParts[1] === 'grid') {
      webcamIndex = parseInt(idParts[2]);
    }

    let webcamName = '';
    if (resortId && !isNaN(webcamIndex)) {
      const resort = data.find(r => r.id === resortId);
      if (resort) {
        const webcams = resort.links || resort.webcams || [];
        if (webcams[webcamIndex]) {
          webcamName = getWebcamName(resort, webcamIndex, webcams[webcamIndex].name) || '';
        }
      }
    }

    if (videoType === 'vivaldi') {
      const vivaldiContainerId = `vivaldi-player-${id}`;
      const vivaldiContainer = document.createElement('div');
      vivaldiContainer.className = 'iframe-container';

      const vivaldiParams = videoUrl.split(':');
      if (vivaldiParams.length === 2) {
        const channel = vivaldiParams[0];
        const serial = vivaldiParams[1];

        const shouldAutoplay = autoplayOverride !== null ? autoplayOverride : autoplayEnabled();
        vivaldiContainer.innerHTML = `<iframe src="vivaldi.html?channel=${channel}&serial=${serial}&autoplay=${shouldAutoplay}" allowfullscreen></iframe>`;
        container.appendChild(vivaldiContainer);

        const iframe = vivaldiContainer.querySelector('iframe');

        // Create a player-like object for Vivaldi iframes to track in manageVideoPlayback
        const vivaldiPlayerWrapper = {
          iframe: iframe,
          container: vivaldiContainer,
          channel: channel,
          serial: serial,
          _paused: !shouldAutoplay,
          el: function () {
            return this.container;
          },
          paused: function () {
            return this._paused;
          },
          play: function () {
            if (this._paused && this.iframe && this.iframe.contentWindow) {
              this.iframe.contentWindow.postMessage({ action: 'play' }, '*');
              this._paused = false;
            }
          },
          pause: function () {
            if (!this._paused && this.iframe && this.iframe.contentWindow) {
              this.iframe.contentWindow.postMessage({ action: 'pause' }, '*');
              this._paused = true;
            }
          }
        };

        // A message posted before vivaldi.html loads is lost, so re-send the wanted state once it loads.
        iframe.addEventListener('load', () => {
          iframe.contentWindow?.postMessage({ action: vivaldiPlayerWrapper._paused ? 'pause' : 'play' }, '*');
        });

        // Track this Vivaldi player for concurrent stream management
        activeVivaldiPlayers.push(vivaldiPlayerWrapper);

        if (resortId && !isNaN(webcamIndex)) {
          addBookmarkButton(container, resortId, webcamIndex, webcamName, videoUrl, videoType, BookmarkButtonType.VIVALDI);
        }

        addCaptureButton(container, () => {
          try {
            if (!iframe.contentDocument.getElementById('player-container')?.classList.contains('playing')) {
              showToastMessage(container, t('messages.captureOnlyWhilePlaying'), 'warning');
              return;
            }
            saveCapture(container, id, vivaldiFrame(iframe));
          } catch (error) {
            console.error('Error capturing frame:', error);
            showToastMessage(container, t('errors.captureError'), 'danger');
          }
        });

        return {
          dispose: function () {
            // Remove from activeVivaldiPlayers when disposed
            const idx = activeVivaldiPlayers.indexOf(vivaldiPlayerWrapper);
            if (idx > -1) {
              activeVivaldiPlayers.splice(idx, 1);
            }
            container.innerHTML = '';
          }
        };
      } else {
        container.innerHTML = '<div class="error-message">Invalid vivaldi video URL format. Expected: "channel:serial"</div>';
        return null;
      }
    }

    if (videoType === 'iframe') {
      const iframeContainer = document.createElement('div');
      iframeContainer.className = 'iframe-container';
      iframeContainer.innerHTML = `<iframe src="${videoUrl}" allowfullscreen></iframe>`;
      container.appendChild(iframeContainer);
      if (canCaptureTab()) addCaptureButton(container, () => saveCapture(container, id, captureTab(iframeContainer)));

      if (resortId && !isNaN(webcamIndex)) {
        addBookmarkButton(container, resortId, webcamIndex, webcamName, videoUrl, videoType, canCaptureTab() ? BookmarkButtonType.VIVALDI : BookmarkButtonType.LINK);
      }

      return {
        dispose: function () {
          container.innerHTML = '';
        }
      };
    }

    if (videoType === 'youtube') {
      const youtubeContainer = document.createElement('div');
      youtubeContainer.className = 'iframe-container';

      const youtubeId = getYoutubeId(videoUrl);
      if (youtubeId) {
        const shouldAutoplay = autoplayOverride !== null ? autoplayOverride : autoplayEnabled();
        const autoplayParam = shouldAutoplay ? '1' : '0';
        youtubeContainer.innerHTML = `<iframe src="https://www.youtube.com/embed/${youtubeId}?autoplay=${autoplayParam}&mute=1" allowfullscreen></iframe>`;
        container.appendChild(youtubeContainer);
        addCaptureButton(container, () => {
          if (canCaptureTab()) saveCapture(container, id, captureTab(youtubeContainer));
          else saveCapture(container, id, youtubeThumbnail(youtubeId, relayBase), t('messages.captureThumbnail'));
        });

        if (resortId && !isNaN(webcamIndex)) {
          addBookmarkButton(container, resortId, webcamIndex, webcamName, videoUrl, videoType, BookmarkButtonType.YOUTUBE);
        }

        return {
          dispose: function () {
            container.innerHTML = '';
          }
        };
      }
    }

    if (videoType === 'image') {
      // Still cameras publish a JPEG instead of a stream; the relay refreshes it every few seconds for all viewers.
      const image = document.createElement('img');
      image.alt = webcamName;
      image.style.cssText = 'display:block;width:100%;aspect-ratio:16/9;object-fit:contain;background:#000';
      container.appendChild(image);
      let picture = null;
      addCaptureButton(container, () => {
        if (picture) saveCapture(container, id, picture);
        else showToastMessage(container, t('errors.videoNotLoaded'), 'warning');
      });
      let objectUrl = null;
      let timer = null;
      const stop = () => {
        clearInterval(timer);
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        objectUrl = null;
      };
      const refresh = () => {
        if (!image.isConnected) { stop(); return; }
        if (document.hidden) return;
        fetch(videoUrl, { cache: 'no-store' })
          .then(response => response.ok ? response.blob() : Promise.reject(new Error(`HTTP ${response.status}`)))
          .then(blob => {
            if (!image.isConnected) return;
            picture = blob;
            const next = URL.createObjectURL(blob);
            image.src = next;
            if (objectUrl) URL.revokeObjectURL(objectUrl);
            objectUrl = next;
          })
          .catch(() => {});
      };
      refresh();
      timer = setInterval(refresh, STILL_CAMERA_INTERVAL);

      if (resortId && !isNaN(webcamIndex)) {
        addBookmarkButton(container, resortId, webcamIndex, webcamName, videoUrl, videoType, BookmarkButtonType.VIVALDI);
      }

      return {
        dispose: function () {
          stop();
          container.innerHTML = '';
        }
      };
    }

    if (videoType === 'link') {
      const linkContainer = document.createElement('div');
      linkContainer.className = 'd-flex justify-content-center align-items-center link-container';

      const linkButton = document.createElement('a');
      linkButton.href = videoUrl;
      linkButton.target = '_blank';
      linkButton.rel = 'noopener noreferrer';
      linkButton.className = 'btn btn-primary btn-lg';
      linkButton.innerHTML = `
        <i class="bi bi-box-arrow-up-right me-2"></i>
        ${t('buttons.externalLink')}
      `;

      linkContainer.appendChild(linkButton);
      container.appendChild(linkContainer);

      if (resortId && !isNaN(webcamIndex)) {
        addBookmarkButton(container, resortId, webcamIndex, webcamName, videoUrl, videoType, BookmarkButtonType.LINK);
      }

      return {
        dispose: function () {
          container.innerHTML = '';
        }
      };
    }

    const resort = getResortAndWebcamFromId(id);
    let linkUrl = null;
    if (resort && resort.webcam && resort.webcam.link) {
      linkUrl = resort.webcam.link;
    }

    const shouldAutoplay = autoplayOverride !== null ? autoplayOverride : autoplayEnabled();
    // Until video.js is there the bare element stays idle; the options below start it.
    const playerReady = typeof videojs !== 'undefined';

    container.innerHTML = `
      <video
        id="webcam-player-${id}"
        class="video-js vjs-theme-forest vjs-big-play-centered"
        controls
        ${shouldAutoplay && playerReady ? 'autoplay' : ''}
        muted
        playsinline
        preload="${shouldAutoplay && playerReady ? 'auto' : 'none'}"
        crossorigin="anonymous"
      >
        <source src="${videoUrl}" type="application/x-mpegURL">
        <p class="vjs-no-js">
          최신 브라우저를 사용하세요.
        </p>
      </video>
    `;

    const startPlayer = () => {
      try {
        const player = videojs(`webcam-player-${id}`, {
          autoplay: shouldAutoplay,
          muted: true,
          controls: true,
          preload: shouldAutoplay ? 'auto' : 'none',
          fluid: true,
          html5: {
            hls: {
              enableLowInitialPlaylist: true,
              smoothQualityChange: true,
              overrideNative: true
            },
            nativeVideoTracks: false,
            nativeAudioTracks: false
          },
          controlBar: {
            captionsButton: false,
            pictureInPictureToggle: false
          },
          notSupportedMessage: t('errors.videoPlayback')
        });

        player.slopesSource = { src: videoUrl, type: 'application/x-mpegURL' };

        addCaptureButton(container, () => {
          const video = player.el().querySelector('video');
          if (video.readyState < 2) {
            showToastMessage(container, t('errors.videoNotLoaded'), 'warning');
            return;
          }
          try {
            saveCapture(container, id, videoFrame(video));
          } catch (error) {
            if (canCaptureTab()) { saveCapture(container, id, captureTab(video)); return; }
            console.error('Error capturing frame:', error);
            showToastMessage(container, t('errors.captureError'), 'danger');
          }
        });

        if (document.pictureInPictureEnabled || (document.exitPictureInPicture && document.requestPictureInPicture)) {
          const pipBtn = document.createElement('button');
          pipBtn.className = 'pip-button';
          pipBtn.innerHTML = `
            <i class="bi bi-pip"></i>
            PIP
          `;
          pipBtn.addEventListener('click', () => togglePictureInPicture(player));
          container.appendChild(pipBtn);
        }

        if (resortId && !isNaN(webcamIndex)) {
          addBookmarkButton(container, resortId, webcamIndex, webcamName, videoUrl, videoType, BookmarkButtonType.DEFAULT);
        }

        // A dropped connection or a page that slept in the background ends a stream; most come back within seconds.
        let retries = 0;
        player.on('playing', () => { setTimeout(() => { if (!player.isDisposed() && !player.paused()) retries = 0; }, 15000); });
        player.on('error', function () {
          const error = player.error();
          console.error('Video player error:', error);
          if (retries < STREAM_RETRY_DELAYS.length) {
            const wasPlaying = shouldAutoplay || player.hasStarted();
            player.error(null);
            setTimeout(() => {
              if (player.isDisposed() || !player.el().isConnected) return;
              player.src({ src: videoUrl, type: 'application/x-mpegURL' });
              if (wasPlaying) player.play()?.catch(() => {});
            }, STREAM_RETRY_DELAYS[retries++]);
            return;
          }

          let directLink = null;
          if (resort && resort.webcam) {
            directLink = resort.webcam.link || null;
          } else {
            const resortData = data.find(r => r.id === resortId);
            if (resortData) {
              const webcams = resortData.links || resortData.webcams || [];
              if (webcams[webcamIndex] && webcams[webcamIndex].link) {
                directLink = webcams[webcamIndex].link;
              }
            }
          }

          let errorHtml = `<div class="error-message"><p>${t('errors.videoPlayback')}</p>`;

          errorHtml += '<div class="d-flex justify-content-center gap-2 mt-3 flex-wrap">';

          if (directLink) {
            errorHtml += `
              <a href="${directLink}" target="_blank" rel="noopener noreferrer" class="btn btn-primary">
                <i class="bi bi-box-arrow-up-right me-2"></i>
                ${t('buttons.originalLink')}
              </a>`;
          }

          errorHtml += `
            <button class="btn btn-secondary retry-button">
              <i class="bi bi-arrow-clockwise me-2"></i>
              ${t('buttons.retry')}
            </button>`;

          errorHtml += '</div>';
          errorHtml += '</div>';
          container.innerHTML = errorHtml;

          if (resortId && !isNaN(webcamIndex)) {
            addBookmarkButton(container, resortId, webcamIndex, webcamName, videoUrl, videoType, BookmarkButtonType.ERROR);
          }

          const retryBtn = container.querySelector('.retry-button');
          if (retryBtn) {
            retryBtn.addEventListener('click', function (e) {
              e.preventDefault();
              console.log('Retrying video load:', id);
              createVideoPlayer(videoUrl, container, id, videoType);
            });
          }
        });

        return player;
      } catch (e) {
        console.error('Error creating video player:', e);
        container.innerHTML = '<div class="error-message">비디오 플레이어를 생성하는 중 오류가 발생했습니다.</div>';

        if (resortId && !isNaN(webcamIndex)) {
          addBookmarkButton(container, resortId, webcamIndex, webcamName, videoUrl, videoType, BookmarkButtonType.ERROR);
        }

        return null;
      }
    };
    if (playerReady) return startPlayer();

    // Callers get a stand-in that the player replaces wherever they keep it.
    let disposed = false;
    const standIn = {
      dispose() {
        disposed = true;
        container.innerHTML = '';
      }
    };
    loadVideoJs().catch(() => {}).then(() => {
      if (disposed || !container.isConnected) return;
      const player = startPlayer();
      for (const list of [activePlayers, quadPlayers]) {
        const index = list.indexOf(standIn);
        if (index >= 0) list[index] = player;
      }
      // A play() before video.js has set the source is lost with preload="none", so playback starts right after it.
      player?.one('sourceset', () => setTimeout(manageVideoPlayback));
    });
    return standIn;
  }

  function togglePictureInPicture(player) {
    const video = player.el().querySelector('video');

    if (!video) return;

    if (document.pictureInPictureElement) {
      document.exitPictureInPicture()
        .catch(error => {
          console.error('Error exiting Picture-in-Picture mode:', error);
        });
    } else if (document.pictureInPictureEnabled || video.requestPictureInPicture) {
      video.requestPictureInPicture()
        .catch(error => {
          console.error('Error entering Picture-in-Picture mode:', error);
        });
    }
  }

  const STILL_CAMERA_INTERVAL = 10000;
  const STREAM_RETRY_DELAYS = [1500, 4000, 8000];
  const relayBase = location.hostname === 'hletrd.github.io' ? 'https://ski.atik.kr' : '';

  const BookmarkButtonType = {
    ERROR: 1,
    LINK: 2,
    YOUTUBE: 3,
    VIVALDI: 4,
    DEFAULT: 0
  };

  function addBookmarkButton(container, resortId, webcamIndex, webcamName, videoUrl, videoType, type = BookmarkButtonType.DEFAULT) {
    if (typeof resortId === 'string' && resortId.includes('favorite-player')) {
      return;
    }

    if (container.querySelector('.bookmark-button')) {
      return;
    }

    const bookmarkBtn = document.createElement('button');
    bookmarkBtn.className = 'bookmark-button';
    bookmarkBtn.setAttribute('data-resort-id', resortId);
    bookmarkBtn.setAttribute('data-webcam-index', webcamIndex);
    bookmarkBtn.innerHTML = `
      <span class="bookmark-icon"><i class="bi bi-bookmark"></i></span>
      ${t('buttons.bookmark')}
    `;
    bookmarkBtn.addEventListener('click', function () {
      toggleFavorite(
        resortId,
        webcamIndex,
        webcamName,
        videoUrl,
        videoType
      );
    });

    if (type === BookmarkButtonType.ERROR) {
      bookmarkBtn.classList.add('bookmark-button-error');
    } else if (type === BookmarkButtonType.LINK) {
      bookmarkBtn.classList.add('bookmark-button-link');
    } else if (type === BookmarkButtonType.YOUTUBE) {
      bookmarkBtn.classList.add('bookmark-button-youtube');
    } else if (type === BookmarkButtonType.VIVALDI) {
      bookmarkBtn.classList.add('bookmark-button-vivaldi');
    }

    container.appendChild(bookmarkBtn);
  }

  function showToastMessage(container, message, type = 'success') {
    const toastMsg = document.createElement('div');
    toastMsg.className = `alert alert-${type} position-absolute top-0 start-50 translate-middle-x mt-3 toast-message`;
    toastMsg.textContent = message;
    container.appendChild(toastMsg);

    setTimeout(() => {
      toastMsg.classList.add('fade-out');
      setTimeout(() => {
        toastMsg.remove();
      }, 500);
    }, 2000);
  }

  function getResortNameForCapture(element) {
    if (element) {
      const favoriteCard = element.closest('.favorite-card');
      if (favoriteCard) {
        const favoriteResort = favoriteCard.querySelector('.favorite-resort');
        if (favoriteResort && favoriteResort.textContent) {
          return sanitizeForFilename(favoriteResort.textContent.trim());
        }
      }
    }

    const resortLabel = document.querySelector('.content-section.active .resort-label');
    if (resortLabel && resortLabel.textContent) {
      return sanitizeForFilename(resortLabel.textContent.trim());
    }

    const hash = window.location.hash.substring(1);
    if (hash) {
      const parts = hash.split('/');
      const resortId = parts[0];
      const resort = data.find(r => r.id === resortId);
      if (resort) {
        return sanitizeForFilename(getResortName(resort));
      }
    }

    const activeMenuItem = document.querySelector('.menu-item.active');
    if (activeMenuItem) {
      const menuText = activeMenuItem.textContent.trim().split('\n')[0];
      return sanitizeForFilename(menuText);
    }

    return 'unknown';
  }

  function getWebcamNameForCapture(element) {
    const videoContainer = element.closest('.video-container, .quad-video');
    if (!videoContainer) return 'unknown';
    const favoriteCard = videoContainer.closest('.favorite-card');
    if (favoriteCard) {
      const favoriteLocation = favoriteCard.querySelector('.favorite-location');
      if (favoriteLocation && favoriteLocation.textContent) {
        return sanitizeForFilename(favoriteLocation.textContent.trim());
      }
    }

    const playerElement = videoContainer.querySelector('.vjs-tech') ||
      videoContainer.querySelector('iframe') ||
      videoContainer.querySelector('.vivaldi-container');

    if (playerElement && playerElement.id) {
      const idMatch = playerElement.id.match(/player-([^-]+)-(\d+)/) ||
        playerElement.id.match(/player-([^-]+)-grid-(\d+)/);

      if (idMatch && idMatch.length >= 3) {
        const resortId = idMatch[1];
        const webcamIndex = parseInt(idMatch[2]);

        const resort = data.find(r => r.id === resortId);
        if (resort) {
          const webcams = resort.links || resort.webcams || [];
          if (webcams[webcamIndex]) {
            return sanitizeForFilename(getWebcamName(resort, webcamIndex, webcams[webcamIndex].name));
          }
        }
      }
    }

    const activeSubmenuItem = document.querySelector('.submenu-item.active');
    if (activeSubmenuItem && !activeSubmenuItem.classList.contains('submenu-item-status')) {
      return sanitizeForFilename(activeSubmenuItem.textContent.trim());
    }

    const inlineTitle = document.querySelector('.content-section.active .inline-title.inline-title-submenu');
    if (inlineTitle && inlineTitle.textContent) {
      return sanitizeForFilename(inlineTitle.textContent.trim());
    }

    const hash = window.location.hash.substring(1);
    if (hash) {
      const parts = hash.split('/');
      if (parts.length > 1) {
        const resortId = parts[0];
        const webcamId = parts[1];
        if (resortId && webcamId && !isNaN(parseInt(webcamId))) {
          const resort = data.find(r => r.id === resortId);
          if (resort) {
            const webcams = resort.links || resort.webcams || [];
            const webcamIndex = parseInt(webcamId);
            if (webcams[webcamIndex]) {
              return sanitizeForFilename(getWebcamName(resort, webcamIndex, webcams[webcamIndex].name));
            }
          }
        }
      }
    }

    const card = element.closest('.video-card');
    if (card) {
      const cardTitle = card.querySelector('h3');
      if (cardTitle) {
        return sanitizeForFilename(cardTitle.textContent.trim());
      }
    }

    return 'webcam';
  }

  function formatTimestamp() {
    const now = new Date();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    const hours = String(now.getHours()).padStart(2, '0');
    const minutes = String(now.getMinutes()).padStart(2, '0');
    const seconds = String(now.getSeconds()).padStart(2, '0');
    return `${month}-${day}_${hours}:${minutes}:${seconds}`;
  }

  function sanitizeForFilename(name) {
    return name
      .replace(/[^가-힣\w\s,()-]/g, '')
      .replace(/\s+/g, '_')
  }

  // Saves what `picture` (a canvas, a Blob or a promise of one) shows, named after the camera.
  async function saveCapture(container, id, picture, message = t('messages.captureSuccess')) {
    const target = getResortAndWebcamFromId(id);
    const names = target
      ? [getResortName(target.resort), getWebcamName(target.resort, (target.resort.links || target.resort.webcams).indexOf(target.webcam), target.webcam.name)].map(sanitizeForFilename)
      : [getResortNameForCapture(container), getWebcamNameForCapture(container)];
    const filename = `capture_${names.join('_')}_${formatTimestamp()}.jpg`;
    try {
      const saved = await saveImage(picture, filename, { hint: t('messages.captureHint'), save: t('buttons.savePhoto'), close: t('buttons.close') });
      if (saved) showToastMessage(container, message, 'success');
    } catch (error) {
      // Declining the browser's tab-sharing prompt is not a failure.
      if (error.name === 'NotAllowedError') return;
      console.error('Error capturing picture:', error);
      showToastMessage(container, t('errors.captureError'), 'danger');
    }
  }

  function addCaptureButton(container, capture) {
    const button = document.createElement('button');
    button.className = 'capture-button';
    button.innerHTML = `
      <i class="bi bi-camera"></i>
      ${t('buttons.capture')}
    `;
    button.addEventListener('click', capture);
    container.appendChild(button);
  }

  // Cameras whose frames the relay has stored (one every ten minutes) get a button that plays them back.
  function addTimelapseButton(container, resort, webcamIndex) {
    const webcam = (resort.links || resort.webcams || [])[webcamIndex];
    if (!webcam || !webcam.name) return;
    hasTimelapse(resort.id, webcam.name, timelapseBase()).then(available => {
      if (!available || !container.isConnected || container.querySelector('.timelapse-button')) return;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'timelapse-button';
      button.innerHTML = `<i class="bi bi-clock-history" aria-hidden="true"></i>${t('timelapse.button')}`;
      button.addEventListener('click', async function () {
        const manifest = await loadTimelapseManifest(timelapseBase());
        const [start, end] = (manifest && manifest.quiet ? manifest.quiet : '').split('-');
        openTimelapse({
          resortId: resort.id,
          name: webcam.name,
          title: getWebcamName(resort, webcamIndex, webcam.name),
          base: timelapseBase(),
          text: {
            title: t('timelapse.title'),
            play: t('timelapse.play'),
            pause: t('timelapse.pause'),
            speed: t('timelapse.speed'),
            close: t('buttons.close'),
            last24h: t('timelapse.last24h'),
            loading: t('timelapse.loading'),
            empty: t('timelapse.empty'),
            error: t('timelapse.error'),
            hint: start && end ? t('timelapse.hint', { start, end }) : t('timelapse.hintAllDay'),
            dayLabel: day => t('timelapse.day', { month: Number(day.slice(4, 6)), day: Number(day.slice(6, 8)) })
          }
        });
      });
      container.appendChild(button);
    });
  }

  function getResortAndWebcamFromId(id) {
    if (!id || !id.includes('-')) return null;

    const parts = id.split('-');
    if (parts.length < 2) return null;

    let resortId = parts[0];
    let webcamIndex = parseInt(parts[1]);

    if (parts[0] === 'quad' && parts.length >= 3) {
      resortId = parts[1];
      webcamIndex = parseInt(parts[2]);
    } else if (parts.length === 3 && parts[1] === 'grid') {
      webcamIndex = parseInt(parts[2]);
    }

    if (isNaN(webcamIndex)) return null;

    const resort = data.find(r => r.id === resortId);
    if (!resort) return null;

    const webcams = resort.links || resort.webcams || [];
    if (!webcams[webcamIndex]) return null;

    return {
      resort: resort,
      webcam: webcams[webcamIndex]
    };
  }

  function getYoutubeId(url) {
    const liveRegExp = /^(?:https?:\/\/)?(?:www\.)?youtube\.com\/live\/([^#&?]*).*/;
    const liveMatch = url.match(liveRegExp);
    if (liveMatch && liveMatch[1] && liveMatch[1].length === 11) {
      return liveMatch[1];
    }

    const regExp = /^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|&v=)([^#&?]*).*/;
    const match = url.match(regExp);
    return (match && match[2].length === 11) ? match[2] : null;
  }

  function setSidebar(open) {
    sidebar.classList.toggle('active', open);
    sidebarBackdrop.classList.toggle('active', open);
    document.body.classList.toggle('sidebar-open', open);
    toggleMenu.setAttribute('aria-expanded', String(open));
  }

  function toggleSidebar() {
    setSidebar(!sidebar.classList.contains('active'));
  }

  function closeSidebar() {
    if (window.innerWidth <= 768) setSidebar(false);
  }

  toggleMenu.setAttribute('aria-expanded', 'false');
  toggleMenu.addEventListener('click', toggleSidebar);

  sidebarBackdrop.addEventListener('click', closeSidebar);

  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && sidebar.classList.contains('active')) setSidebar(false);
  });

  const footer = document.querySelector('.footer');
  if (footer && 'ResizeObserver' in window) {
    new ResizeObserver(() => {
      document.documentElement.style.setProperty('--footer-height', `${footer.offsetHeight}px`);
    }).observe(footer);
  }

  // iOS fires resize when its toolbar collapses on scroll; only a width change can cross the breakpoint.
  let resizeTimer = null;
  let lastWidth = window.innerWidth;
  window.addEventListener('resize', function () {
    isMobile = window.innerWidth <= 768;
    if (window.innerWidth === lastWidth) return;
    lastWidth = window.innerWidth;
    document.body.classList.add('resizing');
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => document.body.classList.remove('resizing'), 200);
    if (window.innerWidth > 768 && sidebar.classList.contains('active')) setSidebar(false);
  });

  window.addEventListener('hashchange', handleHashChange);

  function initializeApp() {
    vivaldiStatusReady = loadVivaldiStatus();

    const initialWeatherDataPromise = fetch('weather.json?v=' + new Date().getTime())
      .then(response => {
        if (!response.ok) {
          console.warn('Weather data not available');
          return null;
        }
        return response.json();
      })
      .then(weatherResult => {
        if (weatherResult) weatherData = weatherResult;
        return weatherResult || null;
      })
      .catch(error => {
        console.error('Error loading weather data:', error);
        return null;
      });

    catalogRequest
      .then(response => {
        if (!response.ok) {
          throw new Error('Network response was not ok');
        }
        return response.json();
      })
      .then(responseData => {
        if (Array.isArray(responseData) && responseData.length > 0) {
          const resorts = responseData.map(openLinkResort);
          // Saved favorites and quad slots hold catalog positions; move them if a resort's cameras were reordered.
          if (applyReorders(resorts, localStorage)) {
            favorites = loadFavorites();
            quadSelections = loadQuadState();
          }
          initializeResorts(resorts);

          return initialWeatherDataPromise.then(existingWeatherData => {
            if (existingWeatherData) {
              return existingWeatherData;
            } else {
              return fetch('weather.json?v=' + new Date().getTime())
                .then(response => {
                  if (!response.ok) {
                    console.warn('Weather data not available');
                    return null;
                  }
                  return response.json();
                });
            }
          });
        } else {
          throw new Error('Invalid data format');
        }
      })
      .then(weatherResult => {
        if (weatherResult) {
          weatherData = weatherResult;
          console.log('Weather data loaded:', weatherData.length, 'locations');

          if (window.location.hash) {
            const parts = window.location.hash.substring(1).split('/');
            const resortId = parts[0];
            if (resortId) {
              updateWeatherDisplay(resortId);
            }
          }

          updateAllResortsWeather();
        }

        return vivaldiStatusReady.then(() => {
          if (window.location.hash) {
            handleHashChange();
          } else {
            updateFavoritesDisplay();
          }
        });
      })
      .catch(error => {
        console.error('Error initializing app:', error);
        const defaultMessage = document.getElementById('default-message');
        if (defaultMessage) {
          defaultMessage.innerHTML = `<div class="error-message p-5 text-center"><h3>${t('errors.loadResortInfo')}</h3><p>${t('errors.refreshPage')}</p></div>`;
          defaultMessage.classList.add('active');
        } else {
          mainContent.innerHTML = `<div class="error-message">${t('errors.loadResortInfo')}</div>`;
        }
      });
  }

  async function refreshWeather() {
    if (document.hidden) return;
    try {
      const response = await fetch(`weather.json?v=${Date.now()}`, { cache: 'no-store' });
      if (!response.ok) return;
      const next = await response.json();
      if (!Array.isArray(next)) return;
      weatherData = next;
      updateAllResortsWeather();
      const resortId = location.hash.slice(1).split('/')[0];
      if (resortId) updateWeatherDisplay(resortId);
    } catch (error) { console.warn('Weather refresh failed:', error); }
  }
  setInterval(refreshWeather, 5 * 60 * 1000);
  document.addEventListener('visibilitychange', refreshWeather);
  refreshSlopeStatus();
  setInterval(refreshSlopeStatus, 5 * 60 * 1000);
  document.addEventListener('visibilitychange', refreshSlopeStatus);

  function loadForecastCharts() {
    Promise.all([fetch('weather.grid.json?v=' + new Date().getTime(), { cache: 'no-store' }), loadCharts()])
      .then(([response]) => {
        if (!response.ok) {
          throw new Error('Failed to load forecast data');
        }
        return response.json();
      })
      .then(gridData => {
        createForecastCharts(gridData);
      })
      .catch(error => {
        console.error('Error loading forecast data:', error);
        const forecastDiv = document.getElementById('forecast');
        if (forecastDiv) {
          forecastDiv.innerHTML = `<div class="alert alert-danger">${t('errors.loadForecast')}</div>`;
        }
      });
  }

  function createForecastCharts(gridData) {
    const forecastDiv = document.getElementById('forecast');
    if (!forecastDiv) return;

    forecastDiv.innerHTML = '';

    const headerDiv = document.createElement('div');
    headerDiv.className = 'forecast-header';
    const updateTime = new Date(gridData.last_fetch_time);
    headerDiv.innerHTML = `<h4>${t('forecast.title')} <small>(${updateTime.toLocaleString(i18n.getLanguage() === 'ko' ? 'ko-KR' : 'en-US', { timeZone: 'Asia/Seoul' })})</small></h4><a href="https://openweathermap.org/" target="_blank" rel="noopener noreferrer">OpenWeather</a>`;
    forecastDiv.appendChild(headerDiv);

    const chartColors = {
      temperature: 'rgb(255, 99, 132)',
      wetBulb: 'rgb(255, 159, 64)',
      wind: 'rgb(54, 162, 235)',
      snowfall: 'rgb(153, 102, 255)'
    };

    const now = new Date();
    const timeLabels = [];
    for (let i = 0; i <= 120; i += 3) {
      const time = new Date(now.getTime() + i * 60 * 60 * 1000);
      timeLabels.push(time);
    }

    const resorts = data.filter(resort => resort.name);

    const chartGrid = document.createElement('div');
    chartGrid.className = 'chart-grid';
    forecastDiv.appendChild(chartGrid);

    // Chart theme for dark mode
    Chart.defaults.color = '#e0e0e0';
    Chart.defaults.borderColor = 'rgba(255, 255, 255, 0.1)';

    // Each chart is drawn as it comes near the screen. The containers have a fixed height, so nothing moves.
    const drawings = new Map();
    const nearScreen = new IntersectionObserver(entries => {
      for (const { isIntersecting, target } of entries) {
        if (!isIntersecting) continue;
        nearScreen.unobserve(target);
        drawings.get(target)?.();
        drawings.delete(target);
      }
    }, { rootMargin: '400px' });

    const forecastData = forecastLocations(gridData).map(entry => ({
      ...entry, forecasts: entry.data.map(point => ({ timestamp: point.time,
        temp: point.temperature, humidity: point.humidity, wet_bulb: point.wet_bulb, wind_speed: point.wind_speed, snow_3h: point.snowfall_3hr }))
    }));

    console.log("Weather data structure:", {
      lastFetchTime: gridData.last_fetch_time,
      weathersCount: forecastData.length,
      sampleData: forecastData[0] || null
    });

    resorts.forEach(resort => {
      const resortName = resort.name;
      const resortDisplayName = getResortName(resort);

      const resortData = forecastData.find(item =>
        item && typeof item === 'object' && item.resort === resortName
      );

      if (!resortData) {
        console.error(`No forecast data found for resort ${resortName}`);
        return;
      }

      const chartContainer = document.createElement('div');
      chartContainer.className = 'chart-container';

      const chartHeader = document.createElement('div');
      chartHeader.className = 'chart-header';

      const chartTitle = document.createElement('h4');
      chartTitle.textContent = resortDisplayName;
      chartHeader.appendChild(chartTitle);

      if (!resortData.forecasts) {
        console.error(`Invalid data format for resort ${resortName}:`, resortData);

        const errorMessage = document.createElement('div');
        errorMessage.className = 'alert alert-warning';
        errorMessage.textContent = t('errors.loadForecast');
        chartContainer.appendChild(errorMessage);
        chartGrid.appendChild(chartContainer);
        return;
      }

      // Ensure forecasts data is valid by filtering out null/undefined entries
      const validForecasts = resortData.forecasts.filter(f => f && typeof f === 'object');

      // Log the first forecast to debug
      if (validForecasts.length > 0) {
        console.log(`Sample forecast for ${resortName}:`, validForecasts[0]);
      }

      if (validForecasts.length === 0) {
        console.error(`No valid forecasts for resort ${resortName}`);

        const errorMessage = document.createElement('div');
        errorMessage.className = 'alert alert-warning';
        errorMessage.textContent = t('errors.loadForecast');
        chartContainer.appendChild(errorMessage);
        chartGrid.appendChild(chartContainer);
        return;
      }

      const maxTemp = Math.max(...validForecasts.map(d => d.temp));
      const minTemp = Math.min(...validForecasts.map(d => d.temp));
      const totalSnowfall = validForecasts.reduce((sum, d) => sum + (d.snow_3h || 0), 0);

      const forecastSummary = document.createElement('div');
      forecastSummary.className = 'forecast-summary';
      forecastSummary.innerHTML = `
        <span class="temp-range">${t('forecast.temperature')}: ${minTemp.toFixed(1)}°C ~ ${maxTemp.toFixed(1)}°C</span>
        <span class="total-snow">${t('forecast.totalSnowfall')}: ${totalSnowfall.toFixed(1)}mm</span>
      `;
      chartHeader.appendChild(forecastSummary);

      chartContainer.appendChild(chartHeader);

      const canvas = document.createElement('canvas');
      canvas.id = `chart-${resort.id}`;
      chartContainer.appendChild(canvas);

      chartGrid.appendChild(chartContainer);

      const temperatureData = [];
      const wetBulbData = [];
      const humidityData = [];
      const windData = [];
      const snowfallData = [];
      const actualTimeLabels = [];

      // Sort forecasts by timestamp to ensure proper order
      validForecasts.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

      // Use actual forecast timestamps instead of generating new ones
      validForecasts.forEach(forecast => {
        if (forecast && forecast.timestamp) {
          const forecastTime = new Date(forecast.timestamp);

          // Only include forecasts in the next 120 hours
          if (forecastTime > now && forecastTime < new Date(now.getTime() + 120 * 60 * 60 * 1000)) {
            actualTimeLabels.push(forecastTime);
            temperatureData.push(forecast.temp);
            wetBulbData.push(forecast.wet_bulb);
            humidityData.push(forecast.humidity);
            windData.push(forecast.wind_speed);
            snowfallData.push(forecast.snow_3h || 0);
          }
        }
      });

      drawings.set(canvas, () => new Chart(canvas, {
        type: 'line',
        data: {
          labels: actualTimeLabels,
          datasets: [
            {
              label: t('forecast.tempLabel'),
              data: temperatureData,
              borderColor: chartColors.temperature,
              backgroundColor: chartColors.temperature + '33',
              borderWidth: 2,
              yAxisID: 'y',
              tension: 0.3,
              pointRadius: 3,
              pointHoverRadius: 5,
              fill: false,
              spanGaps: true
            },
            {
              label: t('forecast.wetBulbLabel'),
              data: wetBulbData,
              borderColor: chartColors.wetBulb,
              backgroundColor: chartColors.wetBulb + '33',
              borderWidth: 1.5,
              borderDash: [4, 3],
              yAxisID: 'y',
              tension: 0.3,
              pointRadius: 0,
              pointHoverRadius: 4,
              fill: false,
              spanGaps: true,
              hidden: wetBulbData.every(value => value === null)
            },
            {
              label: t('forecast.windLabel'),
              data: windData,
              borderColor: chartColors.wind,
              backgroundColor: chartColors.wind + '33',
              borderWidth: 2,
              yAxisID: 'y1',
              tension: 0.3,
              pointRadius: 3,
              pointHoverRadius: 5,
              fill: false,
              spanGaps: true
            },
            {
              label: t('forecast.snowLabel'),
              data: snowfallData,
              borderColor: chartColors.snowfall,
              backgroundColor: chartColors.snowfall + '33',
              borderWidth: 2,
              yAxisID: 'y2',
              tension: 0.3,
              pointRadius: 3,
              pointHoverRadius: 5,
              fill: false,
              spanGaps: true
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: {
            mode: 'index',
            intersect: false
          },
          plugins: {
            tooltip: {
              callbacks: {
                title: function (context) {
                  const date = new Date(context[0].parsed.x);
                  const locale = i18n.getLanguage() === 'ko' ? 'ko-KR' : 'en-US';
                  return date.toLocaleDateString(locale) + ' ' +
                    date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
                },
                afterBody: function (context) {
                  const humidity = humidityData[context[0]?.dataIndex];
                  return humidity === null || humidity === undefined ? '' : `${t('weather.humidity')}: ${humidity.toFixed(0)}%`;
                }
              },
              backgroundColor: 'rgba(0, 0, 0, 0.8)',
              titleColor: '#ffffff',
              bodyColor: '#ffffff',
              borderColor: 'rgba(255, 255, 255, 0.2)',
              borderWidth: 1
            },
            legend: {
              position: 'top',
              labels: {
                usePointStyle: true,
                padding: 15,
                color: '#e0e0e0',
                font: {
                  weight: 'bold'
                }
              }
            }
          },
          scales: {
            x: {
              type: 'time',
              time: {
                unit: 'day',
                displayFormats: {
                  day: 'M/d'
                },
                tooltipFormat: i18n.getLanguage() === 'ko' ? 'yyyy년 MM월 dd일 HH:mm' : 'MMM d, yyyy HH:mm'
              },
              title: {
                display: true,
                text: t('forecast.dateTime'),
                color: '#e0e0e0',
                font: {
                  weight: 'bold'
                }
              },
              ticks: {
                maxRotation: 0,
                color: '#e0e0e0'
              },
              grid: {
                color: 'rgba(255, 255, 255, 0.1)',
                borderColor: 'rgba(255, 255, 255, 0.2)'
              }
            },
            y: {
              type: 'linear',
              display: true,
              position: 'left',
              title: {
                display: true,
                text: t('forecast.tempLabel'),
                color: chartColors.temperature,
                font: {
                  weight: 'bold'
                }
              },
              suggestedMin: minTemp - 5,
              suggestedMax: maxTemp + 5,
              ticks: {
                color: '#e0e0e0'
              },
              grid: {
                color: 'rgba(255, 255, 255, 0.1)',
                borderColor: 'rgba(255, 255, 255, 0.2)'
              }
            },
            y1: {
              type: 'linear',
              display: true,
              position: 'right',
              title: {
                display: true,
                text: t('forecast.windLabel'),
                color: chartColors.wind,
                font: {
                  weight: 'bold'
                }
              },
              grid: {
                drawOnChartArea: false,
                color: 'rgba(255, 255, 255, 0.1)',
                borderColor: 'rgba(255, 255, 255, 0.2)'
              },
              ticks: {
                color: '#e0e0e0'
              }
            },
            y2: {
              type: 'linear',
              display: true,
              position: 'right',
              title: {
                display: true,
                text: t('forecast.snowLabel'),
                color: chartColors.snowfall,
                font: {
                  weight: 'bold'
                }
              },
              grid: {
                drawOnChartArea: false,
                color: 'rgba(255, 255, 255, 0.1)',
                borderColor: 'rgba(255, 255, 255, 0.2)'
              },
              suggestedMin: 0,
              suggestedMax: Math.max(...snowfallData) * 1.5 || 10,
              ticks: {
                color: '#e0e0e0'
              }
            }
          }
        }
      }));
      nearScreen.observe(canvas);
    });

    if (chartGrid.children.length === 0) {
      forecastDiv.innerHTML = '<div class="alert alert-info">예보 데이터가 없습니다.</div>';
    }
  }

  let scrollTimeout;
  function onScrollOrResize() {
    if (scrollTimeout) {
      cancelAnimationFrame(scrollTimeout);
    }
    scrollTimeout = requestAnimationFrame(manageVideoPlayback);
  }

  window.addEventListener('scroll', onScrollOrResize, { passive: true });
  window.addEventListener('resize', onScrollOrResize, { passive: true });

  // Vivaldi, YouTube and iframe embeds return dispose-only handles; only Video.js players expose playback.
  function isPlaybackPlayer(player) {
    return player && typeof player.el === 'function' && typeof player.paused === 'function';
  }

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      activePlayers.forEach(player => {
        if (isPlaybackPlayer(player)) pauseAndUnload(player);
      });
      activeVivaldiPlayers.forEach(player => {
        if (!player.paused()) {
          player.pause();
        }
      });
    } else {
      manageVideoPlayback();
    }
  });

  function manageVideoPlayback() {
    if (!autoplayEnabled() || document.hidden) return;

    // Filter out disposed players or those not in the DOM
    activePlayers = activePlayers.filter(player => {
      if (!isPlaybackPlayer(player)) return true;
      const el = player.el();
      return el && document.body.contains(el);
    });

    // Filter out disposed Vivaldi players or those not in the DOM
    activeVivaldiPlayers = activeVivaldiPlayers.filter(player => {
      const el = player.el();
      return el && document.body.contains(el);
    });

    // Combine active Video.js players and Vivaldi players; never auto-play soft-deleted offline cards.
    const allPlayers = [...activePlayers.filter(isPlaybackPlayer), ...activeVivaldiPlayers]
      .filter(player => !player.el()?.closest?.('.is-offline'));

    const playersWithPosition = allPlayers.map(player => {
      const el = player.el();
      const rect = el.getBoundingClientRect();

      const visibleHeight = Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0);
      const visibleRatio = rect.height > 0 ? Math.max(0, visibleHeight) / rect.height : 0;

      const visible = visibleRatio > 0.3;

      return {
        player,
        rect,
        visible,
        top: rect.top
      };
    });

    const visiblePlayers = playersWithPosition.filter(p => p.visible);
    visiblePlayers.sort((a, b) => a.top - b.top);

    const MAX_CONCURRENT = isMobile ? 4 : 9;
    const playersToPlay = visiblePlayers.slice(0, MAX_CONCURRENT).map(p => p.player);

    allPlayers.forEach(player => {
      if (playersToPlay.includes(player)) resumePlayer(player);
      else pauseAndUnload(player);
    });
  }

  // A paused live stream keeps downloading, so a camera off screen for a while lets go of its stream.
  const UNLOAD_DELAY = 8000;

  function pauseAndUnload(player) {
    if (!player.paused()) player.pause();
    if (!player.slopesSource || player.slopesUnloaded || player.slopesUnloadTimer) return;
    player.slopesUnloadTimer = setTimeout(() => {
      player.slopesUnloadTimer = null;
      if (player.isDisposed() || !player.paused()) return;
      player.slopesUnloaded = true;
      player.reset();
    }, UNLOAD_DELAY);
  }

  function resumePlayer(player) {
    clearTimeout(player.slopesUnloadTimer);
    player.slopesUnloadTimer = null;
    if (player.slopesUnloaded) {
      player.slopesUnloaded = false;
      player.src(player.slopesSource);
    }
    if (player.paused()) player.play()?.catch(() => {});
  }

  // Grid cards start paused and manageVideoPlayback starts the ones on screen; it cannot reach YouTube embeds.
  function gridAutoplay(offline, videoType) {
    return offline || videoType !== 'youtube' ? false : null;
  }

  /* Bug Report Modal Logic */
  const bugReportButton = document.getElementById('bugReportButton');
  const bugReportModal = document.getElementById('bugReportModal');
  const closeBugReportModal = document.getElementById('closeBugReportModal');
  const bugReportForm = document.getElementById('bugReportForm');

  // reCAPTCHA is about 400 KB, so it loads when someone opens the report form.
  const RECAPTCHA_KEY = '6LdnzyUsAAAAAKh6eSEaERifPRTh51qnRnpmX6S0';
  let recaptchaReady = null;
  function loadRecaptcha() {
    recaptchaReady ||= new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = `https://www.google.com/recaptcha/api.js?render=${RECAPTCHA_KEY}`;
      script.async = true;
      script.onload = () => grecaptcha.ready(resolve);
      script.onerror = () => {
        recaptchaReady = null;
        script.remove();
        reject(new Error('reCAPTCHA did not load'));
      };
      document.head.appendChild(script);
    });
    return recaptchaReady;
  }

  if (bugReportButton && bugReportModal) {
    bugReportButton.addEventListener('click', function () {
      bugReportModal.classList.add('active');
      loadRecaptcha().catch(() => {});
    });

    closeBugReportModal.addEventListener('click', function () {
      bugReportModal.classList.remove('active');
    });

    window.addEventListener('click', function (event) {
      if (event.target === bugReportModal) {
        bugReportModal.classList.remove('active');
      }
    });

    bugReportForm.addEventListener('submit', async function (e) {
      e.preventDefault();

      const type = document.getElementById('reportType').value;
      const subheaderTitle = document.getElementById('reportTitle').value;
      const content = document.getElementById('reportContent').value;
      const submitButton = bugReportForm.querySelector('.submit-button');

      submitButton.disabled = true;
      submitButton.textContent = t('bugReport.submitting');

      try {
        await loadRecaptcha();
        const recaptchaResponse = await grecaptcha.execute(RECAPTCHA_KEY, { action: 'submit' });

        const payload = {
          recaptchaResponse: recaptchaResponse,
          type: type,
          title: subheaderTitle,
          content: content
        };

        const response = await fetch('report.php', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(payload)
        });

        const data = await response.json();

        if (data.success) {
          showGlobalToast(t('bugReport.submitted'), 'success');
          bugReportModal.classList.remove('active');
          bugReportForm.reset();
        } else {
          showGlobalToast(t('bugReport.submitFailed') + ': ' + (data.error || 'error'), 'error');
          console.error('Server Error:', data);
        }
      } catch (error) {
        console.error('Error:', error);
        showGlobalToast(t('bugReport.submitError'), 'error');
      } finally {
        submitButton.disabled = false;
        submitButton.textContent = t('bugReport.submit');
      }
    });
  }

  initializeApp();
});
