"use client";

import React, { useEffect, useRef, useState } from "react";
import { forecastLocations, weatherTimeParts } from "../../weather-data.mjs";
import { useI18n } from "@/lib/i18n";
import { loadCharts } from "@/lib/libraries";
import type { ForecastLocation } from "@/lib/types";

declare const Chart: any;

export const ForecastView = React.memo(function ForecastView() {
  const { t } = useI18n();
  const [forecasts, setForecasts] = useState<ForecastLocation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const chartsRef = useRef<Map<string, any>>(new Map());

  const fetchForecasts = () => {
    setLoading(true);
    setError(false);
    void (async () => {
      try {
        const res = await fetch(`/weather.grid.json?v=${Date.now()}`, { cache: "no-store" });
        if (res.ok) {
          const data = forecastLocations(await res.json());
          setForecasts(data);
        } else {
          setError(true);
        }
      } catch {
        setError(true);
      } finally {
        setLoading(false);
      }
    })();
  };

  useEffect(() => {
    fetchForecasts();

    return () => {
      for (const chart of chartsRef.current.values()) {
        if (chart && typeof chart.destroy === "function") {
          chart.destroy();
        }
      }
      chartsRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (!forecasts.length) return;

    let cancelled = false;
    // Each chart is drawn as it comes near the screen. The canvases sit in boxes of a fixed height, so nothing moves.
    const drawings = new Map<Element, () => void>();
    const nearScreen = new IntersectionObserver((entries) => {
      for (const { isIntersecting, target } of entries) {
        if (!isIntersecting) continue;
        nearScreen.unobserve(target);
        drawings.get(target)?.();
        drawings.delete(target);
      }
    }, { rootMargin: "400px" });

    function renderCharts() {
      // Destroy old charts before recreating
      for (const chart of chartsRef.current.values()) {
        if (chart && typeof chart.destroy === "function") {
          chart.destroy();
        }
      }
      chartsRef.current.clear();

      forecasts.forEach((forecast) => {
        const canvasId = `forecast-chart-${forecast.resort}-${forecast.name}`.replace(/\s+/g, "-");
        const canvas = document.getElementById(canvasId) as HTMLCanvasElement | null;
        if (!canvas || !forecast.data?.length) return;

        drawings.set(canvas, () => {
          const ctx = canvas.getContext("2d");
          if (!ctx) return;

          const labels = forecast.data.map(d => new Date(d.time).toLocaleString(undefined, { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }));
          const temps = forecast.data.map(d => d.temperature);
          const wetBulbs = forecast.data.map(d => d.wet_bulb);
          const humidities = forecast.data.map(d => d.humidity);
          const winds = forecast.data.map(d => d.wind_speed);
          const snows = forecast.data.map(d => d.snowfall_3hr);

          const isDark = document.documentElement.getAttribute("data-theme") !== "light";
          const textColor = isDark ? "#ccc" : "#333";
          const gridColor = isDark ? "rgba(255,255,255,0.1)" : "rgba(0,0,0,0.1)";

          const chart = new Chart(ctx, {
            type: "line",
            data: {
              labels,
              datasets: [
                {
                  label: t("weather.temperature") || "Temperature",
                  data: temps,
                  borderColor: "#ff6384",
                  backgroundColor: "rgba(255, 99, 132, 0.1)",
                  yAxisID: "y",
                  tension: 0.3,
                },
                {
                  label: t("forecast.wetBulbLabel"),
                  data: wetBulbs,
                  borderColor: "#ff9f40",
                  backgroundColor: "rgba(255, 159, 64, 0.1)",
                  borderWidth: 1.5,
                  borderDash: [4, 3],
                  pointRadius: 0,
                  yAxisID: "y",
                  tension: 0.3,
                  spanGaps: true,
                  hidden: wetBulbs.every(value => value === null),
                },
                {
                  label: t("weather.windSpeed") || "Wind (m/s)",
                  data: winds,
                  borderColor: "#36a2eb",
                  backgroundColor: "rgba(54, 162, 235, 0.1)",
                  yAxisID: "y",
                  tension: 0.3,
                },
                {
                  label: t("forecast.snowLabel"),
                  data: snows,
                  borderColor: "#4bc0c0",
                  backgroundColor: "rgba(75, 192, 192, 0.3)",
                  type: "bar",
                  yAxisID: "y1",
                },
              ],
            },
            options: {
              responsive: true,
              maintainAspectRatio: false,
              interaction: { mode: "index", intersect: false },
              scales: {
                x: {
                  ticks: { color: textColor, maxRotation: 45 },
                  grid: { color: gridColor },
                },
                y: {
                  type: "linear",
                  position: "left",
                  ticks: { color: textColor },
                  grid: { color: gridColor },
                },
                y1: {
                  type: "linear",
                  position: "right",
                  min: 0,
                  ticks: { color: textColor },
                  grid: { drawOnChartArea: false },
                },
              },
              plugins: {
                legend: { labels: { color: textColor } },
                tooltip: {
                  callbacks: {
                    afterBody: (items: Array<{ dataIndex: number }>) => {
                      const humidity = humidities[items[0]?.dataIndex];
                      return humidity === null || humidity === undefined ? "" : `${t("weather.humidity")}: ${humidity.toFixed(0)}%`;
                    },
                  },
                },
              },
            },
          });

          chartsRef.current.set(canvasId, chart);
        });
        nearScreen.observe(canvas);
      });
    }

    loadCharts().then(() => { if (!cancelled) renderCharts(); }, (error) => console.error("Forecast charts:", error));
    return () => { cancelled = true; nearScreen.disconnect(); };
  }, [forecasts, t]);

  if (loading) {
    return (
      <div className="content-section active">
        <h2>{t("nav.forecast") || "Forecast"}</h2>
        <div className="d-flex justify-content-center p-4">
          <div className="spinner-border" role="status">
            <span className="visually-hidden">Loading...</span>
          </div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="content-section active">
        <h2>{t("nav.forecast") || "Forecast"}</h2>
        <div className="text-center p-4">
          <p>{t("forecast.loadError") || "Failed to load forecast data."}</p>
          <button className="btn btn-secondary" onClick={fetchForecasts}>
            <i className="bi bi-arrow-clockwise me-2" />
            {t("buttons.retry") || "Retry"}
          </button>
        </div>
      </div>
    );
  }

  if (!forecasts.length) {
    return (
      <div className="content-section active">
        <h2>{t("nav.forecast") || "Forecast"}</h2>
        <p>{t("forecast.noData") || "No forecast data available."}</p>
      </div>
    );
  }

  return (
    <div className="content-section active">
      <h2>{t("nav.forecast") || "Forecast"}</h2>
      <a href="https://openweathermap.org/" target="_blank" rel="noopener noreferrer">OpenWeather</a>
      <div className="forecast-charts">
        {forecasts.map((forecast) => {
          const canvasId = `forecast-chart-${forecast.resort}-${forecast.name}`.replace(/\s+/g, "-");
          return (
            <div key={canvasId} className="forecast-chart-wrapper" style={{ marginBottom: 24 }}>
              <h4>{forecast.resort} {forecast.name}</h4>
              {forecast.update_time && (
                <p style={{ fontSize: "0.8em", color: "#999" }}>
                  {t("forecast.updateTime", { date: `${weatherTimeParts(forecast.update_time).month}/${weatherTimeParts(forecast.update_time).day}`, time: `${weatherTimeParts(forecast.update_time).hours}:${weatherTimeParts(forecast.update_time).minutes}` })}
                </p>
              )}
              <div style={{ height: 300 }}>
                <canvas id={canvasId} />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
});
