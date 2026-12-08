type Picture = HTMLCanvasElement | Blob;
export function saveImage(picture: Picture | Promise<Picture> | unknown, filename: string, text: { hint: string; save: string; close: string }): Promise<boolean>;
export function canCaptureTab(): boolean;
export function captureTab(element: Element): Promise<HTMLCanvasElement>;
export function youtubeThumbnail(id: string, base?: string): Promise<Blob>;
export function vivaldiFrame(iframe: HTMLIFrameElement): HTMLCanvasElement;
export function videoFrame(video: HTMLVideoElement): HTMLCanvasElement;
