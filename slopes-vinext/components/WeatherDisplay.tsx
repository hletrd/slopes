"use client";

import React from "react";
import { latestWeather, isWeatherStale, weatherTimeParts, wetBulbTemperature, canMakeSnow } from "../../weather-data.mjs";
import { useI18n } from "@/lib/i18n";
import type { WeatherLocation, WeatherDataPoint } from "@/lib/types";

interface WeatherMetricProps {
  className: string;
  icon: string;
  value: number;
  unit: string;
  decimals?: number;
  title?: string;
}

function WeatherMetric({ className, icon, value, unit, decimals = 1, title }: WeatherMetricProps) {
  return (
    <span className={className} title={title}>
      <i className={icon} />
      {Number(value).toFixed(decimals)}{unit}
    </span>
  );
}

// Snowmaking depends on the wet-bulb temperature, which humidity alone does not tell. A small check marks conditions
// cold and dry enough; the tooltip and screen readers say what it means. Outdated observations get no mark.
function WetBulbMetric({ data }: { data: WeatherDataPoint }) {
  const { t } = useI18n();
  const wetBulb = wetBulbTemperature(data.temperature, data.humidity);
  if (wetBulb === null) return null;
  const ok = canMakeSnow(wetBulb) && !isWeatherStale(data);
  return (
    <span className="wet-bulb" title={ok ? `${t('weather.wetBulb')} (${t('weather.snowmakingOk')})` : t('weather.wetBulb')}>
      <i className="bi bi-thermometer-snow" />
      {t('weather.wetBulbShort')} {wetBulb.toFixed(1)}°C
      {ok && <><i className="bi bi-check-lg snowmaking-ok" aria-hidden="true" /><span className="visually-hidden">{t('weather.snowmakingOk')}</span></>}
    </span>
  );
}

function SnowmakingHint() {
  const { t } = useI18n();
  return <p className="weather-hint">{t('weather.snowmakingHint')}</p>;
}

function WeatherDataRow({ data }: { data: WeatherDataPoint }) {
  const { t } = useI18n();
  const metrics = [
    ['temperature', 'temperature', 'bi bi-thermometer-half', '°C', 1],
    ['humidity', 'humidity', 'bi bi-moisture', '%', 0],
    ['wind_speed', 'wind-speed', 'bi bi-wind', 'm/s', 1],
    ['rainfall', 'rainfall', 'bi bi-droplet-fill', 'mm', 1],
    ['snowfall_3hr', 'snowfall', 'bi bi-snow', 'cm', 1],
  ] as const;
  return (
    <div className="weather-data">
      {metrics.filter(([field]) => data[field] !== null).map(([field, className, icon, unit, decimals], index) => (
        <React.Fragment key={field}>
          {index > 0 && " "}
          <WeatherMetric className={className} icon={icon} value={data[field]!} unit={unit} decimals={decimals}
            title={field === 'humidity' ? t('weather.humidity') : undefined} />
          {field === 'humidity' && wetBulbTemperature(data.temperature, data.humidity) !== null && <> <WetBulbMetric data={data} /></>}
        </React.Fragment>
      ))}
    </div>
  );
}

function WeatherTime({ time, source }: { time: string; source?: string }) {
  const { t } = useI18n();
  return <span className="weather-update-time">
    {t('weather.updateTime', weatherTimeParts(time))}
    {source && ` (${source})`}
    {isWeatherStale({ time }) && `, ${t('weather.stale')}`}
  </span>;
}

interface WeatherDisplayProps {
  weatherData: WeatherLocation[];
  resortName: string;
  showSource?: boolean;
}

export function WeatherDisplay({ weatherData, resortName, showSource = true }: WeatherDisplayProps) {
  const { t, getWeatherLocationName } = useI18n();

  const resortWeather = weatherData.filter(w => w.resort === resortName);
  if (resortWeather.length === 0) return null;

  return (
    <div className="weather-container">
      {resortWeather.map((locationData) => {
        if (!locationData?.data?.length) return null;
        const mostRecent = latestWeather(locationData);
        if (!mostRecent) return null;

        let displayName = locationData.name;
        if (displayName.startsWith("리조트_")) {
          displayName = getWeatherLocationName(displayName.replace("리조트_", ""));
        } else {
          displayName = getWeatherLocationName(displayName);
        }


        return (
          <div key={`${locationData.resort}-${locationData.name}`} className="weather-info-wrapper">
            <div className="weather-info">
              <div className="location-name">
                {displayName}
                <WeatherTime time={mostRecent.time} source={showSource ? t(locationData.name.startsWith('리조트_') ? 'weather.resortProvided' : 'weather.kmaProvided') : undefined} />
              </div>
              <WeatherDataRow data={mostRecent} />
            </div>
          </div>
        );
      })}
      {resortWeather.some(location => {
        const point = latestWeather(location);
        return point && wetBulbTemperature(point.temperature, point.humidity) !== null;
      }) && <SnowmakingHint />}
    </div>
  );
}

interface AllResortsWeatherProps {
  weatherData: WeatherLocation[];
  resortNames: Array<{ id: string; name: string }>;
  onSelectResort?: (resortId: string) => void;
}

export function AllResortsWeather({ weatherData, resortNames, onSelectResort }: AllResortsWeatherProps) {
  const { t, getResortName: getResortNameI18n, getWeatherLocationName } = useI18n();

  if (!weatherData.length || !resortNames.length) return null;

  // KMA data
  const kmaEntries: Array<{ resortId: string; displayName: string; data: WeatherDataPoint; timestamp: string }> = [];
  // Resort-provided data
  const resortEntries: Array<{ resortId: string; displayName: string; data: WeatherDataPoint; timestamp: string }> = [];

  for (const resort of resortNames) {
    const baseWeather = weatherData.find(w => w.resort === resort.name && w.name === "스키하우스");
    const basePoint = latestWeather(baseWeather);
    if (basePoint) {
      const mostRecent = basePoint;
      kmaEntries.push({
        resortId: resort.id,
        displayName: getResortNameI18n(resort.id, resort.name),
        data: mostRecent,
        timestamp: mostRecent.time,
      });
    }

    const resortProvided = weatherData.filter(w => w.resort === resort.name && w.name.startsWith("리조트_"));
    for (const rp of resortProvided) {
      const mostRecent = latestWeather(rp);
      if (mostRecent) {
        const locName = rp.name.replace("리조트_", "");
        resortEntries.push({
          resortId: resort.id,
          displayName: getWeatherLocationName(locName),
          data: mostRecent,
          timestamp: mostRecent.time,
        });
      }
    }
  }

  if (!kmaEntries.length && !resortEntries.length) return null;

  return (
    <div className="all-resorts-weather">
      {kmaEntries.length > 0 && (
        <>
          <h3>
            {t("weather.allResortsTitle") || "Weather"}{" "}
            <span style={{ fontSize: "0.6em", fontWeight: "normal", color: "#999", marginLeft: 6 }}>
              {t("weather.kmaData") || "KMA data"}
            </span>
          </h3>
          <SnowmakingHint />
          <div className="weather-container">
            {kmaEntries.map((entry) => (
              <a
                key={`kma-${entry.resortId}`}
                href={`#${entry.resortId}`}
                className="weather-info-wrapper weather-info-link"
                onClick={(e) => {
                  if (onSelectResort && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
                    e.preventDefault();
                    onSelectResort(entry.resortId);
                  }
                }}
              >
                <div className="weather-info">
                  <span className="location-name">{entry.displayName}<WeatherTime time={entry.timestamp} /></span>
                  <WeatherDataRow data={entry.data} />
                </div>
              </a>
            ))}
          </div>
        </>
      )}
      {resortEntries.length > 0 && (
        <>
          <h3 style={{ marginTop: 16 }}>
            {t("weather.allResortsTitle") || "Weather"}{" "}
            <span style={{ fontSize: "0.6em", fontWeight: "normal", color: "#999", marginLeft: 6 }}>
              {t("weather.resortData") || "Resort data"}
            </span>
          </h3>
          <div className="weather-container">
            {resortEntries.map((entry, idx) => (
              <a
                key={`resort-${entry.resortId}-${idx}`}
                href={`#${entry.resortId}`}
                className="weather-info-wrapper weather-info-link"
                onClick={(e) => {
                  if (onSelectResort && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
                    e.preventDefault();
                    onSelectResort(entry.resortId);
                  }
                }}
              >
                <div className="weather-info">
                  <span className="location-name">{entry.displayName}<WeatherTime time={entry.timestamp} /></span>
                  <WeatherDataRow data={entry.data} />
                </div>
              </a>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
