document.addEventListener('DOMContentLoaded', function() {
  const addToHomeButton = document.getElementById('addToHomeButton');
  const installationModal = document.getElementById('installationModal');
  const closeModal = document.getElementById('closeModal');
  const iOSInstructions = document.getElementById('iOSInstructions');
  const androidInstructions = document.getElementById('androidInstructions');
  let deferredPrompt;

  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;

  const isStandalone = window.matchMedia('(display-mode: standalone)').matches ||
                      window.navigator.standalone || document.referrer.includes('android-app://');

  if (isIOS) {
    iOSInstructions.style.display = 'block';
    androidInstructions.style.display = 'none';
  } else {
    iOSInstructions.style.display = 'none';
    androidInstructions.style.display = 'block';
  }

  if ((isIOS || /Android/.test(navigator.userAgent)) && !isStandalone) {
    addToHomeButton.style.display = 'flex';
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    addToHomeButton.style.display = 'flex';
  });

  addToHomeButton.addEventListener('click', () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      deferredPrompt.userChoice.then((choiceResult) => {
        if (choiceResult.outcome === 'accepted') {
          console.log('User accepted the install prompt');
          addToHomeButton.style.display = 'none';
        }
        deferredPrompt = null;
      });
    } else {
      installationModal.style.display = 'block';
    }
  });

  closeModal.addEventListener('click', () => {
    installationModal.style.display = 'none';
  });

  window.addEventListener('appinstalled', (evt) => {
    addToHomeButton.style.display = 'none';
  });

  const infoButton = document.getElementById('infoButton');
  const infoModal = document.getElementById('infoModal');
  const closeInfoModal = document.getElementById('closeInfoModal');

  infoButton.addEventListener('click', () => {
    infoModal.style.display = 'flex';
  });

  closeInfoModal.addEventListener('click', () => {
    infoModal.style.display = 'none';
  });

  infoModal.addEventListener('click', (e) => {
    if (e.target === infoModal) {
      infoModal.style.display = 'none';
    }
  });

  if ('serviceWorker' in navigator) {
    if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
      navigator.serviceWorker.getRegistrations()
        .then(registrations => registrations.forEach(registration => registration.unregister()));
      return;
    }

    // A new service worker takes control immediately; pages that ran under the previous one reload once.
    // First visits have no controller and are not reloaded. Nor are pages opened within the last minute: they come
    // from the network first, so they already run the new files.
    const JUST_OPENED = 60 * 1000;
    const hadController = Boolean(navigator.serviceWorker.controller);
    let refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || refreshing || performance.now() < JUST_OPENED) return;
      refreshing = true;
      window.location.reload();
    });

    navigator.serviceWorker.register('./service-worker.js')
      .then(registration => {
        setInterval(() => registration.update().catch(() => {}), 60 * 60 * 1000);
      })
      .catch(error => console.error('Service Worker registration failed:', error));
  }
});
