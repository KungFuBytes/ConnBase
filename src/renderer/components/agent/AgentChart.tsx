import React, { useMemo } from 'react';
import { BarChart3, LineChart, PieChart } from 'lucide-react';
import type { AgentChartSpec } from '../../../shared/types/agent';

const PALETTE = [
  '#6366F1',
  '#22D3EE',
  '#34D399',
  '#FBBF24',
  '#FB7185',
  '#A78BFA',
  '#38BDF8',
  '#F97316',
];

export const AgentChart: React.FC<{ chart: AgentChartSpec }> = ({ chart }) => {
  const points = useMemo(() => {
    return (chart.data || []).map((row, idx) => {
      const label = String(row[chart.xKey] ?? `#${idx + 1}`);
      const num = Number(row[chart.yKey] ?? 0);
      return { label, value: Number.isFinite(num) ? num : 0 };
    });
  }, [chart]);

  if (points.length === 0) return null;

  const maxVal = Math.max(1, ...points.map((p) => Math.abs(p.value)));
  const totalVal = points.reduce((a, p) => a + Math.max(0, p.value), 0) || 1;

  return (
    <div className="rounded-lg border border-[var(--cb-border)] bg-[var(--cb-canvas)] p-3 space-y-2">
      <div className="flex items-center justify-between text-xs">
        <span className="font-semibold flex items-center gap-1.5 text-[var(--cb-text)]">
          {chart.type === 'bar' ? (
            <BarChart3 className="w-3.5 h-3.5 text-[var(--cb-accent)]" />
          ) : chart.type === 'line' ? (
            <LineChart className="w-3.5 h-3.5 text-cyan-400" />
          ) : (
            <PieChart className="w-3.5 h-3.5 text-emerald-400" />
          )}
          {chart.title}
        </span>
        <span className="text-[10px] text-[var(--cb-muted)]">
          {chart.xKey} / {chart.yKey}
        </span>
      </div>

      {chart.type === 'bar' && (
        <div className="space-y-1.5 pt-1">
          {points.map((p, i) => {
            const pct = Math.max(2, Math.round((Math.abs(p.value) / maxVal) * 100));
            return (
              <div key={i} className="space-y-0.5">
                <div className="flex justify-between text-[11px] font-mono-code">
                  <span className="truncate max-w-[65%] text-[var(--cb-secondary)]">{p.label}</span>
                  <span className="text-[var(--cb-text)] font-medium">
                    {p.value.toLocaleString()}
                  </span>
                </div>
                <div className="h-2 rounded-full bg-[var(--cb-surface)] overflow-hidden">
                  <div
                    className="h-full rounded-full transition-all"
                    style={{
                      width: `${pct}%`,
                      backgroundColor: PALETTE[i % PALETTE.length],
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {chart.type === 'line' && (
        <svg viewBox="0 0 360 150" className="w-full h-36">
          <line x1="28" y1="125" x2="348" y2="125" stroke="rgba(148,163,184,0.25)" strokeWidth="1" />
          <line x1="28" y1="15" x2="28" y2="125" stroke="rgba(148,163,184,0.25)" strokeWidth="1" />
          {(() => {
            const coords = points.map((p, i) => {
              const x =
                points.length === 1
                  ? 188
                  : 36 + (i / (points.length - 1)) * 304;
              const y = 120 - (Math.max(0, p.value) / maxVal) * 98;
              return { x, y, ...p };
            });
            const polyline = coords.map((c) => `${c.x},${c.y}`).join(' ');
            return (
              <>
                <polyline
                  fill="none"
                  stroke="#22D3EE"
                  strokeWidth="2.2"
                  strokeLinejoin="round"
                  points={polyline}
                />
                {coords.map((c, idx) => (
                  <g key={idx}>
                    <circle cx={c.x} cy={c.y} r="3.2" fill="#6366F1" stroke="#E0E7FF" strokeWidth="1" />
                    <text
                      x={c.x}
                      y="141"
                      textAnchor="middle"
                      fontSize="8.5"
                      fill="#94A3B8"
                    >
                      {c.label.slice(0, 8)}
                    </text>
                  </g>
                ))}
              </>
            );
          })()}
        </svg>
      )}

      {chart.type === 'pie' && (
        <div className="flex items-center gap-4 pt-1">
          <svg viewBox="0 0 120 120" className="w-28 h-28 shrink-0">
            {(() => {
              let accAngle = -Math.PI / 2;
              return points.map((p, i) => {
                const slice = (Math.max(0, p.value) / totalVal) * Math.PI * 2;
                const x1 = 60 + 48 * Math.cos(accAngle);
                const y1 = 60 + 48 * Math.sin(accAngle);
                accAngle += slice;
                const x2 = 60 + 48 * Math.cos(accAngle);
                const y2 = 60 + 48 * Math.sin(accAngle);
                const largeArc = slice > Math.PI ? 1 : 0;
                const d =
                  points.length === 1
                    ? 'M 60 12 A 48 48 0 1 1 59.99 12 Z'
                    : `M 60 60 L ${x1} ${y1} A 48 48 0 ${largeArc} 1 ${x2} ${y2} Z`;
                return <path key={i} d={d} fill={PALETTE[i % PALETTE.length]} opacity="0.9" />;
              });
            })()}
            <circle cx="60" cy="60" r="22" fill="var(--cb-canvas)" />
          </svg>
          <div className="flex-1 min-w-0 space-y-1 text-[11px]">
            {points.slice(0, 8).map((p, i) => (
              <div key={i} className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 truncate text-[var(--cb-secondary)]">
                  <span
                    className="w-2.5 h-2.5 rounded-xs shrink-0"
                    style={{ backgroundColor: PALETTE[i % PALETTE.length] }}
                  />
                  <span className="truncate">{p.label}</span>
                </span>
                <span className="font-mono-code text-[var(--cb-text)] shrink-0">
                  {Math.round((Math.max(0, p.value) / totalVal) * 100)}%
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
