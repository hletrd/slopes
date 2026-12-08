// Saves captured pictures. Phones get the share sheet, whose "Save Image" puts the picture in the photo library; a
// plain download on an iPhone lands in the Files app instead.
const isApple = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isMobile = () => isApple() || /Android/i.test(navigator.userAgent);

const toBlob = canvas => new Promise((resolve, reject) => {
  canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('Empty picture'))), 'image/jpeg', 0.92);
});

function download(blob, filename) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

// Some in-app browsers have no share sheet, and Safari refuses one that opens too long after the tap. The picture is
// then shown to be saved with a long press, or shared with a fresh tap.
function preview(file, text) {
  const url = URL.createObjectURL(file);
  const sheet = document.createElement('div');
  sheet.className = 'save-image-sheet';
  const image = new Image();
  image.src = url;
  image.alt = file.name;
  const hint = document.createElement('p');
  hint.textContent = text.hint;
  const buttons = document.createElement('div');
  const button = (label, action) => {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    element.addEventListener('click', action);
    buttons.append(element);
  };
  const close = () => { sheet.remove(); URL.revokeObjectURL(url); };
  if (navigator.canShare?.({ files: [file] })) button(text.save, () => navigator.share({ files: [file] }).then(close, () => {}));
  button(text.close, close);
  sheet.append(image, hint, buttons);
  (document.fullscreenElement || document.body).append(sheet);
}

// `picture` is a canvas or an image Blob, or a promise of one. Resolves to false when the visitor cancels.
export async function saveImage(picture, filename, text) {
  const source = await picture;
  const blob = source instanceof Blob ? source : await toBlob(source);
  // Phones reject colons in file names.
  const file = new File([blob], filename.replaceAll(':', '-'), { type: blob.type || 'image/jpeg' });
  if (!isMobile()) { download(file, file.name); return true; }
  if (navigator.canShare?.({ files: [file] })) {
    try {
      // Only the file: with a title beside it, the iPhone offers "Save to Files" instead of "Save Image".
      await navigator.share({ files: [file] });
      return true;
    } catch (error) {
      if (error.name === 'AbortError') return false;
    }
  }
  if (isApple()) preview(file, text); else download(file, file.name);
  return true;
}

export const canCaptureTab = () => Boolean(navigator.mediaDevices?.getDisplayMedia) && !isMobile();

// Players inside another site's frame cannot be read by a page, so the browser films this tab and one frame is cropped.
export async function captureTab(element) {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: 'browser' }, preferCurrentTab: true, selfBrowserSurface: 'include' });
  try {
    const video = document.createElement('video');
    video.muted = true;
    video.srcObject = stream;
    await video.play();
    // The browser's own prompt is still fading out of the first frames.
    await new Promise(resolve => setTimeout(resolve, 400));
    const box = element.getBoundingClientRect();
    const scale = video.videoWidth / innerWidth;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(box.width * scale);
    canvas.height = Math.round(box.height * scale);
    canvas.getContext('2d').drawImage(video, box.left * scale, box.top * scale, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    stream.getTracks().forEach(track => track.stop());
  }
}

// YouTube refreshes a live stream's thumbnail every few minutes.
export async function youtubeThumbnail(id, base = '') {
  for (const name of ['maxresdefault_live', 'hqdefault_live']) {
    const response = await fetch(`${base}/relay/youtube/${id}/${name}.jpg`);
    if (response.ok) return response.blob();
  }
  throw new Error('No live thumbnail');
}

// The Vivaldi player paints either a canvas or an <img>, with the recording time in a label above it.
export function vivaldiFrame(iframe) {
  const host = iframe.contentDocument;
  const source = [...host.querySelectorAll('canvas.img-responsive, img.img-responsive')]
    .find(element => element.style.display !== 'none' && (element.naturalWidth || (element.tagName === 'CANVAS' && element.width)));
  if (!source) throw new Error('No frame yet');
  const canvas = document.createElement('canvas');
  canvas.width = source.naturalWidth || source.width;
  canvas.height = source.naturalHeight || source.height;
  const context = canvas.getContext('2d');
  context.drawImage(source, 0, 0);
  const time = host.querySelector('.__video-timestamp')?.textContent.trim();
  if (time) {
    const size = Math.round(canvas.height / 28);
    context.font = `600 ${size}px sans-serif`;
    context.textBaseline = 'top';
    context.lineWidth = size / 5;
    context.strokeStyle = '#000';
    context.fillStyle = '#fff';
    context.strokeText(time, size * 0.6, size * 0.5);
    context.fillText(time, size * 0.6, size * 0.5);
  }
  return canvas;
}

// Plain videos: draws the current frame, or throws when the browser does not let the page read it.
export function videoFrame(video) {
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const context = canvas.getContext('2d');
  context.drawImage(video, 0, 0);
  context.getImageData(0, 0, 1, 1);
  return canvas;
}
