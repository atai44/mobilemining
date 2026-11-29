import { useEffect, useRef, useState } from 'preact/hooks';
import { addAlbumPage, albumPageCount, openAlbum, startAlbum } from '../scanActions';
import { showToast } from '../store';

/**
 * Several pages in a row: the camera stays open, each photo is kept or retaken, and kept photos
 * are read in the background while the next ones are taken. Done opens them as one document.
 */
export function MultiScan({ onClose }: { onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const [shot, setShot] = useState<{ blob: Blob; url: string } | null>(null);
  const [count, setCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  // The camera's picture is shown once it is really playing (before that a browser shows a grey
  // box with a play button), and the shutter is locked from the press until the photo is kept or dropped.
  const [live, setLive] = useState(false);
  const taking = useRef(false);

  useEffect(() => {
    let gone = false;
    startAlbum();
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

  const take = () => {
    const v = video.current;
    if (!v?.videoWidth || taking.current || shot) return;
    // One press, one photo: the picture freezes at once (so the press is seen to have worked),
    // and further presses are ignored until this photo has been dealt with.
    taking.current = true;
    v.pause();
    const c = document.createElement('canvas');
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    c.getContext('2d')!.drawImage(v, 0, 0);
    c.toBlob((blob) => {
      if (blob) setShot({ blob, url: URL.createObjectURL(blob) });
      else { taking.current = false; void v.play().catch(() => {}); }
    }, 'image/jpeg', 0.92);
  };
  const drop = () => {
    if (shot) URL.revokeObjectURL(shot.url);
    setShot(null);
    taking.current = false;
    void video.current?.play().catch(() => {});
  };
  const keep = () => { if (!shot) return; setCount(addAlbumPage(shot.blob)); drop(); };
  const done = async () => {
    if (shot) keep();
    if (!albumPageCount()) { onClose(); return; }
    onClose();
    await openAlbum(1).catch((e) => showToast(String((e as Error).message ?? e), 'error'));
  };

  return (
    <div class="multiscan" data-testid="multiscan">
      {error ? (
        <div class="multiscan-error"><p>{error}</p><button class="button" onClick={onClose}>Close</button></div>
      ) : (
        <>
          <video ref={video} playsInline muted autoPlay class={shot ? 'hidden' : live ? '' : 'starting'} poster="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==" onPlaying={() => setLive(true)} />
          {shot && <img src={shot.url} alt="The photo just taken" />}
          <div class="multiscan-count" data-testid="multiscan-count">{count} kept</div>
          <div class="multiscan-bar">
            {shot ? (
              <>
                <button class="button" onClick={drop} data-testid="multiscan-redo">Redo</button>
                <button class="button primary" onClick={keep} data-testid="multiscan-keep">Keep</button>
                <button class="button" onClick={done} data-testid="multiscan-done">Keep, done</button>
              </>
            ) : (
              <>
                <button class="button" onClick={onClose}>Cancel</button>
                <button class="shutter" onPointerDown={(e) => { e.preventDefault(); take(); }} onClick={take} disabled={!live} aria-label="Take the photo" data-testid="multiscan-shutter" />
                <button class="button" onClick={done} disabled={!count} data-testid="multiscan-done">Done</button>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}
