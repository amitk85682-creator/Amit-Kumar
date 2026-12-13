import type { PosterTheme } from '../types';

export type BackdropPresetKey = 'diwali' | 'blockbuster' | 'premiere' | 'thriller';

export interface BackdropPreset {
  key: BackdropPresetKey;
  label: string;
  src: string;
  accentHex: string;
  fallbackGradient: [string, string];
}

export const BACKDROP_PRESETS: Record<BackdropPresetKey, BackdropPreset> = {
  blockbuster: {
    key: 'blockbuster',
    label: 'Blockbuster Hype',
    src: '/src/assets/images/poster_blockbuster_hype_1797148075110.jpg',
    accentHex: '#E11D48',
    fallbackGradient: ['#0F172A', '#1E1B4B'],
  },
  diwali: {
    key: 'diwali',
    label: 'Diwali Festive',
    src: '/src/assets/images/poster_diwali_cinema_1797148078165.jpg',
    accentHex: '#F59E0B',
    fallbackGradient: ['#3B0F19', '#1C1110'],
  },
  premiere: {
    key: 'premiere',
    label: 'Bollywood Premiere',
    src: '/src/assets/images/poster_bollywood_premiere_1797148077674.jpg',
    accentHex: '#DC2626',
    fallbackGradient: ['#230B0F', '#09090B'],
  },
  thriller: {
    key: 'thriller',
    label: 'OTT Night Thriller',
    src: '/src/assets/images/poster_ott_thriller_1797148082534.jpg',
    accentHex: '#0EA5E9',
    fallbackGradient: ['#0C1929', '#09090B'],
  },
};

export const THEME_ACCENT: Record<PosterTheme, string> = {
  hype: '#E11D48',
  festival: '#F59E0B',
  premiere: '#DC2626',
  ott: '#0EA5E9',
};
