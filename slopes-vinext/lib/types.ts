export interface Coordinate {
  latitude: number;
  longitude: number;
  name: string;
}

export interface WebcamLink {
  link?: string;
  name: string;
  video?: string;
  video_type?: "youtube" | "vivaldi" | "iframe" | "link" | "image";
  offline?: boolean;
}

export interface Resort {
  id: string;
  name: string;
  coordinates?: Coordinate[];
  links?: WebcamLink[];
  webcams?: WebcamLink[];
  homepage?: string;
  passes?: string[];
  status?: string;
  info?: Partial<Record<"dining" | "rental" | "lesson" | "transport", string>>;
  is_north_korea?: boolean;
  closed?: boolean;
  fetch?: boolean;
  fetch_weather?: boolean;
  hide_preview?: boolean;
  open_link?: boolean;
}

export interface WeatherDataPoint {
  time: string;
  temperature: number | null;
  humidity: number | null;
  wind_speed: number | null;
  rainfall: number | null;
  snowfall_3hr: number | null;
}

export interface WeatherLocation {
  resort: string;
  name: string;
  timestamp: string;
  data: WeatherDataPoint[];
}

export interface ForecastDataPoint {
  time: string;
  temperature: number;
  humidity: number | null;
  wet_bulb: number | null;
  wind_speed: number | null;
  snowfall_3hr: number | null;
}

export interface ForecastLocation {
  resort: string;
  name: string;
  data: ForecastDataPoint[];
  update_time?: string;
}

export interface FavoriteItem {
  resortId: string;
  webcamIndex: number;
  webcamName: string;
  resortName: string;
  videoUrl: string;
  videoType?: string;
}

export interface AppSettings {
  autoplay: boolean;
  darkMode: boolean;
  settingsVersion?: number;
  autoplayOnDataSaver?: boolean;
}

export type SupportedLanguage = "ko" | "en";

export interface TranslationData {
  [key: string]: string | TranslationData;
}

export interface SlopeStatusItem {
  name: string;
  open: boolean;
  grooming?: boolean;
  sessions?: Partial<Record<"dawn" | "day" | "night" | "late", boolean>>;
  level?: string;
  note?: string;
  group?: string;
}

export interface ResortSlopeHours {
  dawn?: string;
  day?: string;
  grooming?: string;
  night?: string;
  late?: string;
}

export interface ResortSlopeStatus {
  ok: boolean;
  checkedAt?: string;
  updatedAt?: string;
  error?: string;
  scheduled?: boolean;
  note?: string;
  hours?: ResortSlopeHours;
  slopes?: SlopeStatusItem[];
  lifts?: SlopeStatusItem[];
}

export interface SlopeStatusData {
  updatedAt: string;
  resorts: Record<string, ResortSlopeStatus>;
}
