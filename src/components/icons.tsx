// Line icons drawn in the current text colour. (No emoji anywhere in the app: they look different
// on every device and don't follow the theme.)
import type { ComponentChildren } from 'preact';

const Svg = ({ children, size = 20 }: { children: ComponentChildren; size?: number }) => (
  <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">{children}</svg>
);
type P = { size?: number };

export const SpeakerIcon = (p: P) => <Svg {...p}><path d="M4 9.5h3l4-3.5v12l-4-3.5H4z" /><path d="M15 9a4 4 0 0 1 0 6M17.5 6.5a7.5 7.5 0 0 1 0 11" /></Svg>;
export const PencilIcon = (p: P) => <Svg {...p}><path d="M4 20l1-4L16 5l3 3L8 19z" /><path d="M14 7l3 3" /></Svg>;
export const KeyboardIcon = (p: P) => <Svg {...p}><rect x="3" y="6" width="18" height="12" rx="1.5" /><path d="M7 10h.01M11 10h.01M15 10h.01M7 14h10" /></Svg>;
export const TrashIcon = (p: P) => <Svg {...p}><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12M10 11v5M14 11v5" /></Svg>;
export const ImageIcon = (p: P) => <Svg {...p}><rect x="3.5" y="5" width="17" height="14" rx="1.5" /><circle cx="9" cy="10" r="1.6" /><path d="M4 17l5-4 4 3 3-2 4 3" /></Svg>;
/** Open the card in Anki. */
export const CardIcon = (p: P) => <Svg {...p}><rect x="4" y="5" width="13" height="15" rx="1.5" /><path d="M8 3.5h11a1 1 0 0 1 1 1V17" /><path d="M7.5 10h6M7.5 14h4" /></Svg>;
export const RotateIcon = (p: P) => <Svg {...p}><path d="M19 12a7 7 0 1 1-2.2-5.1" /><path d="M19 4v4h-4" /></Svg>;
export const SavedIcon = (p: P) => <Svg {...p}><path d="M7 4h10a1 1 0 0 1 1 1v15l-6-4-6 4V5a1 1 0 0 1 1-1z" /></Svg>;
/** Reading order of the blocks on a page. */
export const OrderIcon = (p: P) => <Svg {...p}><path d="M10 7h10M10 12h10M10 17h10" /><path d="M4.5 6l1-.7V9M4 15.2c.3-.8 2-.9 2 .2 0 .8-2 1.300-2 2.100h2" /></Svg>;
export const CopyIcon = (p: P) => <Svg {...p}><rect x="8" y="8" width="11" height="12" rx="1.5" /><path d="M5 16V5a1 1 0 0 1 1-1h9" /></Svg>;
/** Words not yet in Anki. */
export const NewWordsIcon = (p: P) => <Svg {...p}><rect x="4" y="5" width="16" height="14" rx="1.5" /><path d="M10 10.200a2 2 0 1 1 2.700 1.900c-.5.200-.7.600-.7 1.100" /><path d="M12 16h.01" /></Svg>;
export const ZoomInIcon = (p: P) => <Svg {...p}><circle cx="11" cy="11" r="6" /><path d="M20 20l-4.500-4.500M11 8.500v5M8.500 11h5" /></Svg>;
export const ZoomOutIcon = (p: P) => <Svg {...p}><circle cx="11" cy="11" r="6" /><path d="M20 20l-4.500-4.500M8.500 11h5" /></Svg>;
/** An eye; struck through when tapping it will hide things. */
export const EyeIcon = ({ slash, size = 22 }: { slash?: boolean; size?: number }) => (
  <Svg size={size}><path d="M2.500 12s3.500-6 9.500-6 9.500 6 9.500 6-3.500 6-9.500 6-9.500-6-9.500-6z" /><circle cx="12" cy="12" r="2.800" />{slash && <path d="M4.500 19.500l15-15" />}</Svg>
);
export const CheckIcon = (p: P) => <Svg {...p}><path d="M5 12.5l4.5 4.5L19 7.5" /></Svg>;
export const CrossIcon = (p: P) => <Svg {...p}><path d="M6 6l12 12M18 6L6 18" /></Svg>;
export const PagesIcon = (p: P) => <Svg {...p}><rect x="4" y="7" width="12" height="14" rx="1.5" /><path d="M8 7V4.5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1V16a1 1 0 0 1-1 1h-3" /></Svg>;
export const AddPageIcon = (p: P) => <Svg {...p}><path d="M4 8h3l1.500-2h7L17 8h3v11H4z" /><path d="M12 10.500v6M9 13.500h6" /></Svg>;
