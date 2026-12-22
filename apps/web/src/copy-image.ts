async function pngFrom(url: string): Promise<Blob> {
  const image = new Image();
  image.src = url;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  canvas.getContext("2d")?.drawImage(image, 0, 0);
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("Empty image"))), "image/png"),
  );
}

export const canCopyImages = () =>
  typeof ClipboardItem !== "undefined" && navigator.clipboard?.write !== undefined;

export function copyImage(url: string) {
  return navigator.clipboard.write([new ClipboardItem({ "image/png": pngFrom(url) })]);
}
