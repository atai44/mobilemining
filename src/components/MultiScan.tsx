import { useEffect, useRef, useState } from 'preact/hooks';
import { addAlbumPage, albumPageCount, openAlbum, showAddedAlbumPages, startAlbum } from '../scanActions';
import { CheckIcon, CrossIcon, PagesIcon } from './icons';
import { showToast } from '../store';

/**
 * Several pages in a row: the camera stays open, each photo is kept (the check, on the right) or
 * dropped (the cross, on the left), and kept photos are read in the background while the next
 * ones are taken. The pages button at the top opens them as one document. The shutter sits in
 * the middle, away from both answers, so the press that takes a photo cannot also answer it.
 */
export function MultiScan({ onClose, add }: { onClose: () => void; add?: boolean }) {
  // Adding to the open scan: its pages stay, and the new ones come after them.
  const before = useRef(add ? albumPageCount() : 0);
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const [shot, setShot] = useState<{ blob: Promise<Blob | null> } | null>(null);
  const [count, setCount] = useState(before.current);
  const [error, setError] = useState<string | null>(null);
  // The camera's picture is shown once it is really playing (before that a browser shows a grey
  // box with a play button), and the shutter is locked from the press until the photo is kept or dropped.
  const [live, setLive] = useState(false);
  const taking = useRef(false);

  useEffect(() => {
    let gone = false;
    if (!add) startAlbum();
    navigator.mediaDevices?.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } } })
      .then((s) => {
        if (gone) { s.getTracks().forEach((t) => t.stop()); return; }
        stream.current = s;
        if (video.current) { video.current.srcObject = s; void video.current.play().catch(() => {}); }
      })
      .catch((e) => setError(e?.name === 'NotAllowedError' ? 'The camera was not allowed.' : `No camera (${e?.message ?? e})`));
    if (!navigator.mediaDevices?.getUserMedia) setError('This browser gives no access to the camera.');
    return () => { gone = true; stream.current?.getTracks().forEach((t) => t.stop()); };
  }, []);

  // Photos being turned into files, in the order taken. (That step waits for the device to be
  // idle, which it isn't while earlier pages are being read: the buttons don't wait for it.)
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  const take = () => {
    const v = video.current;
    if (!v?.videoWidth || taking.current || shot) return;
    // One press, one photo: the picture freezes at once (so the press is seen to have worked),
    // and further presses are ignored until this photo has been dealt with.
    taking.current = true;
    v.pause();
    const c = document.createElement('canvas');
    // (No larger than the reader uses.)
    const k = Math.min(1, 3000 / Math.max(v.videoWidth, v.videoHeight));
    c.width = Math.round(v.videoWidth * k);
    c.height = Math.round(v.videoHeight * k);
    c.getContext('2d')!.drawImage(v, 0, 0, c.width, c.height);
    setShot({ blob: new Promise<Blob | null>((res) => c.toBlob(res, 'image/jpeg', 0.92)) });
  };
  const drop = () => {
    setShot(null);
    taking.current = false;
    void video.current?.play().catch(() => {});
  };
  const keep = () => {
    if (!shot) return;
    const photo = shot.blob;
    queue.current = queue.current.then(async () => { const b = await photo; if (b) addAlbumPage(b); else showToast('That photo could not be kept.', 'error'); });
    setCount((n) => n + 1);
    drop();
  };
  const done = async () => {
    if (shot) keep();
    onClose();
    await queue.current;
    if (albumPageCount() <= before.current) return;
    await (add ? showAddedAlbumPages(before.current + 1) : openAlbum(1)).catch((e) => showToast(String((e as Error).message ?? e), 'error'));
  };

  return (
    <div class="multiscan" data-testid="multiscan">
      {error ? (
        <div class="multiscan-error"><p>{error}</p><button class="button" onClick={onClose}>Close</button></div>
      ) : (
        <>
          <video ref={video} playsInline muted autoPlay class={live ? '' : 'starting'} poster="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==" onPlaying={() => setLive(true)} />
          <button class="multiscan-top left" onClick={onClose} data-testid="multiscan-cancel">Cancel</button>
          <button class="multiscan-top right" onClick={done} disabled={!count && !shot} aria-label="Open the pages taken" title="Open the pages" data-testid="multiscan-done">
            <PagesIcon size={26} /><span data-testid="multiscan-count">{count}</span>
          </button>
          <div class="multiscan-bar">
            <button class="round" onClick={drop} disabled={!shot} aria-label="Drop this photo and take it again" data-testid="multiscan-redo"><CrossIcon size={30} /></button>
            <button class="shutter" onPointerDown={(e) => { e.preventDefault(); take(); }} onClick={take} disabled={!live || !!shot} aria-label="Take the photo" data-testid="multiscan-shutter" />
            <button class="round keep" onClick={keep} disabled={!shot} aria-label="Keep this photo" data-testid="multiscan-keep"><CheckIcon size={30} /></button>
          </div>
        </>
      )}
    </div>
  );
}
