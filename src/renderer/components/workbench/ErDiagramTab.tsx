import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Copy,
  Download,
  KeyRound,
  LayoutGrid,
  Link2,
  Loader2,
  Maximize2,
  RefreshCw,
  Search,
  Table2,
  Wrench,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { ErDiagramData, ErTableNode } from '../../../shared/types/database';
import type { WorkspaceTab } from '../../../shared/types/workspace';
import { formatError } from '../../../shared/utils/formatters';
import { getApi } from '../../services/api';
import { useAppStore } from '../../store/useAppStore';

interface ErDiagramTabProps {
  tab: WorkspaceTab;
}

interface NodePos {
  x: number;
  y: number;
}

const CARD_WIDTH = 240;
const HEADER_HEIGHT = 34;
const ROW_HEIGHT = 24;

function calcCardHeight(node: ErTableNode): number {
  return HEADER_HEIGHT + Math.max(1, node.columns.length) * ROW_HEIGHT + 10;
}

function autoLayout(tables: ErTableNode[]): Record<string, NodePos> {
  const cols = Math.max(2, Math.ceil(Math.sqrt(tables.length)));
  const positions: Record<string, NodePos> = {};
  const colHeights = new Array<number>(cols).fill(48);

  tables.forEach((tbl, idx) => {
    const colIdx = idx % cols;
    const x = 52 + colIdx * (CARD_WIDTH + 96);
    const y = colHeights[colIdx];
    positions[tbl.table] = { x, y };
    colHeights[colIdx] = y + calcCardHeight(tbl) + 56;
  });

  return positions;
}

function buildMermaidEr(data: ErDiagramData): string {
  const lines: string[] = ['erDiagram'];
  for (const t of data.tables) {
    lines.push(`  ${t.table.replace(/[^A-Za-z0-9_]/g, '_')} {`);
    for (const c of t.columns) {
      const safeType = (c.type || 'TEXT').replace(/\s+/g, '_').replace(/[^A-Za-z0-9_(),]/g, '');
      const safeName = c.name.replace(/[^A-Za-z0-9_]/g, '_');
      const pk = c.primaryKey ? ' PK' : '';
      lines.push(`    ${safeType || 'TEXT'} ${safeName}${pk}`);
    }
    lines.push('  }');
  }
  for (const e of data.edges) {
    const from = e.fromTable.replace(/[^A-Za-z0-9_]/g, '_');
    const to = e.toTable.replace(/[^A-Za-z0-9_]/g, '_');
    lines.push(`  ${to} ||--o{ ${from} : "${e.fromColumn}"`);
  }
  return lines.join('\n');
}

export const ErDiagramTab: React.FC<ErDiagramTabProps> = ({ tab }) => {
  const openTab = useAppStore((s) => s.openTab);
  const pushToast = useAppStore((s) => s.pushToast);

  const database = tab.database || '';
  const [data, setData] = useState<ErDiagramData | null>(null);
  const [loading, setLoading] = useState(false);
  const [positions, setPositions] = useState<Record<string, NodePos>>({});
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [search, setSearch] = useState('');
  const [hoveredTable, setHoveredTable] = useState<string | null>(null);

  const dragRef = useRef<
    | { mode: 'node'; table: string; startMouseX: number; startMouseY: number; origX: number; origY: number }
    | { mode: 'pan'; startMouseX: number; startMouseY: number; origPanX: number; origPanY: number }
    | null
  >(null);

  const loadDiagram = useCallback(async () => {
    setLoading(true);
    try {
      const res = await getApi().sql.getErDiagram(tab.connectionId, database, tab.schema);
      setData(res);
      setPositions(autoLayout(res.tables));
      setZoom(1);
      setPan({ x: 0, y: 0 });
    } catch (err) {
      pushToast({ level: 'error', title: '加载 ER 关系图失败', detail: formatError(err) });
    } finally {
      setLoading(false);
    }
  }, [tab.connectionId, database, tab.schema]);

  useEffect(() => {
    loadDiagram();
  }, [loadDiagram]);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      if (d.mode === 'node') {
        const dx = (e.clientX - d.startMouseX) / zoom;
        const dy = (e.clientY - d.startMouseY) / zoom;
        setPositions((prev) => ({
          ...prev,
          [d.table]: { x: Math.round(d.origX + dx), y: Math.round(d.origY + dy) },
        }));
      } else {
        setPan({
          x: d.origPanX + (e.clientX - d.startMouseX),
          y: d.origPanY + (e.clientY - d.startMouseY),
        });
      }
    };
    const onUp = () => {
      dragRef.current = null;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [zoom]);

  const fkColumnSet = useMemo(() => {
    const set = new Set<string>();
    if (!data) return set;
    for (const e of data.edges) {
      set.add(`${e.fromTable}.${e.fromColumn}`);
    }
    return set;
  }, [data]);

  const canvasBounds = useMemo(() => {
    if (!data || data.tables.length === 0) return { width: 1400, height: 900 };
    let maxX = 1200;
    let maxY = 800;
    for (const t of data.tables) {
      const p = positions[t.table] || { x: 0, y: 0 };
      maxX = Math.max(maxX, p.x + CARD_WIDTH + 160);
      maxY = Math.max(maxY, p.y + calcCardHeight(t) + 160);
    }
    return { width: maxX, height: maxY };
  }, [data, positions]);

  const handleCopyMermaid = async () => {
    if (!data) return;
    await navigator.clipboard.writeText(buildMermaidEr(data));
    pushToast({ level: 'success', title: '已复制 Mermaid ER 图代码到剪贴板' });
  };

  const handleExportSvg = () => {
    if (!data) return;
    const { width, height } = canvasBounds;
    const parts: string[] = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" style="background:#0B0E14;font-family:Segoe UI,sans-serif">`,
    ];

    for (const edge of data.edges) {
      const fromNode = data.tables.find((t) => t.table === edge.fromTable);
      const toNode = data.tables.find((t) => t.table === edge.toTable);
      if (!fromNode || !toNode) continue;
      const p1 = positions[fromNode.table] || { x: 0, y: 0 };
      const p2 = positions[toNode.table] || { x: 0, y: 0 };
      const y1 =
        p1.y + HEADER_HEIGHT + Math.max(0, fromNode.columns.findIndex((c) => c.name === edge.fromColumn)) * ROW_HEIGHT + 12;
      const y2 =
        p2.y + HEADER_HEIGHT + Math.max(0, toNode.columns.findIndex((c) => c.name === edge.toColumn)) * ROW_HEIGHT + 12;
      const leftToRight = p1.x + CARD_WIDTH < p2.x;
      const x1 = leftToRight ? p1.x + CARD_WIDTH : p1.x;
      const x2 = leftToRight ? p2.x : p2.x + CARD_WIDTH;
      const cx = (x1 + x2) / 2;
      parts.push(
        `<path d="M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}" fill="none" stroke="#6366F1" stroke-width="2" opacity="0.8"/>`
      );
    }

    for (const t of data.tables) {
      const p = positions[t.table] || { x: 0, y: 0 };
      const h = calcCardHeight(t);
      parts.push(`<g transform="translate(${p.x},${p.y})">`);
      parts.push(
        `<rect width="${CARD_WIDTH}" height="${h}" rx="8" fill="#141B2A" stroke="#313E59" stroke-width="1.2"/>`
      );
      parts.push(
        `<rect width="${CARD_WIDTH}" height="${HEADER_HEIGHT}" rx="8" fill="#1E2940"/>`
      );
      parts.push(
        `<text x="12" y="21" fill="#F1F5F9" font-size="12" font-weight="600">${t.table}</text>`
      );
      t.columns.forEach((col, i) => {
        const cy = HEADER_HEIGHT + i * ROW_HEIGHT + 17;
        const badge = col.primaryKey ? '[PK] ' : '';
        parts.push(
          `<text x="12" y="${cy}" fill="${col.primaryKey ? '#FBBF24' : '#CBD5E1'}" font-size="11">${badge}${col.name}</text>`
        );
        parts.push(
          `<text x="${CARD_WIDTH - 10}" y="${cy}" text-anchor="end" fill="#64748B" font-size="10">${col.type}</text>`
        );
      });
      parts.push('</g>');
    }

    parts.push('</svg>');
    const blob = new Blob([parts.join('\n')], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${database || 'schema'}-er-diagram.svg`;
    a.click();
    URL.revokeObjectURL(url);
    pushToast({ level: 'success', title: '已导出 ER 关系图 SVG 文件' });
  };

  const q = search.trim().toLowerCase();

  return (
    <div className="h-full flex flex-col bg-[var(--cb-canvas)] select-none">
      {/* Toolbar */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-[var(--cb-border)] bg-[var(--cb-panel)]">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-[var(--cb-text)]">
            ER 关系图 · {database}
            {tab.schema ? `.${tab.schema}` : ''}
          </span>
          {data && (
            <span className="text-[11px] text-[var(--cb-muted)]">
              {data.tables.length} 张表 · {data.edges.length} 条外键关系
            </span>
          )}
          <div className="relative ml-2">
            <Search className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 text-[var(--cb-muted)]" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="高亮定位表名..."
              className="w-44 pl-7 pr-2 py-1 text-xs rounded bg-[var(--cb-input)] border border-[var(--cb-border)] focus:border-brand-500 outline-none"
            />
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            onClick={() => setZoom((z) => Math.max(0.4, +(z - 0.12).toFixed(2)))}
            title="缩小"
            className="p-1.5 rounded border border-[var(--cb-border)] hover:bg-[var(--cb-hover)] text-[var(--cb-secondary)]"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <span className="text-[11px] font-mono-code w-11 text-center text-[var(--cb-secondary)]">
            {Math.round(zoom * 100)}%
          </span>
          <button
            onClick={() => setZoom((z) => Math.min(1.8, +(z + 0.12).toFixed(2)))}
            title="放大"
            className="p-1.5 rounded border border-[var(--cb-border)] hover:bg-[var(--cb-hover)] text-[var(--cb-secondary)]"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => {
              setZoom(1);
              setPan({ x: 0, y: 0 });
            }}
            title="重置视图"
            className="p-1.5 rounded border border-[var(--cb-border)] hover:bg-[var(--cb-hover)] text-[var(--cb-secondary)]"
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => data && setPositions(autoLayout(data.tables))}
            className="flex items-center gap-1 px-2.5 py-1 rounded text-xs border border-[var(--cb-border)] hover:bg-[var(--cb-hover)] text-[var(--cb-secondary)]"
          >
            <LayoutGrid className="w-3.5 h-3.5" />
            自动排布
          </button>
          <button
            onClick={handleCopyMermaid}
            disabled={!data}
            className="flex items-center gap-1 px-2.5 py-1 rounded text-xs border border-[var(--cb-border)] hover:bg-[var(--cb-hover)] text-[var(--cb-secondary)]"
          >
            <Copy className="w-3.5 h-3.5" />
            Mermaid
          </button>
          <button
            onClick={handleExportSvg}
            disabled={!data}
            className="flex items-center gap-1 px-2.5 py-1 rounded text-xs border border-brand-500/40 bg-brand-500/15 text-[var(--cb-accent)] hover:bg-brand-500/25"
          >
            <Download className="w-3.5 h-3.5" />
            导出 SVG
          </button>
          <button
            onClick={loadDiagram}
            disabled={loading}
            className="p-1.5 rounded border border-[var(--cb-border)] hover:bg-[var(--cb-hover)] text-[var(--cb-secondary)]"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Interactive Pan/Zoom Canvas */}
      <div
        onMouseDown={(e) => {
          if ((e.target as HTMLElement).closest('[data-er-card="true"]')) return;
          dragRef.current = {
            mode: 'pan',
            startMouseX: e.clientX,
            startMouseY: e.clientY,
            origPanX: pan.x,
            origPanY: pan.y,
          };
        }}
        onWheel={(e) => {
          if (e.ctrlKey) {
            e.preventDefault();
            setZoom((z) =>
              Math.max(0.4, Math.min(1.8, +(z + (e.deltaY < 0 ? 0.08 : -0.08)).toFixed(2)))
            );
          }
        }}
        className="flex-1 min-h-0 relative overflow-hidden cursor-grab active:cursor-grabbing"
        style={{
          backgroundImage:
            'radial-gradient(circle, rgba(148,163,184,0.16) 1px, transparent 1px)',
          backgroundSize: `${22 * zoom}px ${22 * zoom}px`,
          backgroundPosition: `${pan.x}px ${pan.y}px`,
        }}
      >
        {loading ? (
          <div className="h-full flex items-center justify-center gap-2 text-xs text-[var(--cb-muted)]">
            <Loader2 className="w-5 h-5 animate-spin text-[var(--cb-accent)]" />
            正在解析表结构与外键关系...
          </div>
        ) : data && data.tables.length === 0 ? (
          <div className="h-full flex items-center justify-center text-xs text-[var(--cb-muted)]">
            当前数据库下没有可用于生成 ER 图的数据表
          </div>
        ) : data ? (
          <div
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: '0 0',
              width: canvasBounds.width,
              height: canvasBounds.height,
            }}
            className="relative"
          >
            {/* SVG Relationship Edges Layer */}
            <svg
              width={canvasBounds.width}
              height={canvasBounds.height}
              className="absolute inset-0 pointer-events-none"
            >
              <defs>
                <marker
                  id="er-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="#6366F1" />
                </marker>
                <marker
                  id="er-arrow-hi"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="#22D3EE" />
                </marker>
              </defs>

              {data.edges.map((edge) => {
                const fromNode = data.tables.find((t) => t.table === edge.fromTable);
                const toNode = data.tables.find((t) => t.table === edge.toTable);
                if (!fromNode || !toNode) return null;

                const p1 = positions[fromNode.table] || { x: 0, y: 0 };
                const p2 = positions[toNode.table] || { x: 0, y: 0 };
                const fromColIdx = Math.max(
                  0,
                  fromNode.columns.findIndex((c) => c.name === edge.fromColumn)
                );
                const toColIdx = Math.max(
                  0,
                  toNode.columns.findIndex((c) => c.name === edge.toColumn)
                );
                const y1 = p1.y + HEADER_HEIGHT + fromColIdx * ROW_HEIGHT + ROW_HEIGHT / 2;
                const y2 = p2.y + HEADER_HEIGHT + toColIdx * ROW_HEIGHT + ROW_HEIGHT / 2;

                const leftToRight = p1.x + CARD_WIDTH / 2 <= p2.x + CARD_WIDTH / 2;
                const x1 = leftToRight ? p1.x + CARD_WIDTH : p1.x;
                const x2 = leftToRight ? p2.x : p2.x + CARD_WIDTH;
                const dx = Math.max(45, Math.abs(x2 - x1) * 0.45);
                const c1x = leftToRight ? x1 + dx : x1 - dx;
                const c2x = leftToRight ? x2 - dx : x2 + dx;

                const highlighted =
                  hoveredTable === edge.fromTable || hoveredTable === edge.toTable;

                return (
                  <g key={edge.id}>
                    <path
                      d={`M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}`}
                      fill="none"
                      stroke={highlighted ? '#22D3EE' : '#6366F1'}
                      strokeWidth={highlighted ? 2.4 : 1.6}
                      strokeOpacity={hoveredTable && !highlighted ? 0.25 : 0.85}
                      markerEnd={highlighted ? 'url(#er-arrow-hi)' : 'url(#er-arrow)'}
                    />
                    <circle cx={x1} cy={y1} r={3.5} fill={highlighted ? '#22D3EE' : '#818CF8'} />
                  </g>
                );
              })}
            </svg>

            {/* Draggable Table Cards */}
            {data.tables.map((tbl) => {
              const pos = positions[tbl.table] || { x: 0, y: 0 };
              const matchesSearch = q && tbl.table.toLowerCase().includes(q);
              const isRelated =
                hoveredTable === tbl.table ||
                data.edges.some(
                  (e) =>
                    (e.fromTable === hoveredTable && e.toTable === tbl.table) ||
                    (e.toTable === hoveredTable && e.fromTable === tbl.table)
                );

              return (
                <div
                  key={tbl.table}
                  data-er-card="true"
                  onMouseEnter={() => setHoveredTable(tbl.table)}
                  onMouseLeave={() => setHoveredTable(null)}
                  style={{
                    left: pos.x,
                    top: pos.y,
                    width: CARD_WIDTH,
                  }}
                  className={`absolute rounded-lg border bg-[var(--cb-panel)] shadow-xl overflow-hidden transition-opacity ${
                    matchesSearch
                      ? 'border-cyan-400 ring-2 ring-cyan-400/30'
                      : hoveredTable === tbl.table
                        ? 'border-brand-400 shadow-brand-950/50'
                        : 'border-[var(--cb-border-strong)]'
                  } ${hoveredTable && !isRelated ? 'opacity-45' : 'opacity-100'}`}
                >
                  {/* Card Header (drag handle) */}
                  <div
                    onMouseDown={(e) => {
                      e.stopPropagation();
                      dragRef.current = {
                        mode: 'node',
                        table: tbl.table,
                        startMouseX: e.clientX,
                        startMouseY: e.clientY,
                        origX: pos.x,
                        origY: pos.y,
                      };
                    }}
                    style={{ height: HEADER_HEIGHT }}
                    className="flex items-center justify-between px-2.5 bg-[var(--cb-surface)] border-b border-[var(--cb-border)] cursor-move"
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <Table2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      <span className="text-xs font-semibold font-mono-code truncate text-[var(--cb-text)]">
                        {tbl.table}
                      </span>
                    </div>

                    <div className="flex items-center gap-0.5 shrink-0">
                      <button
                        title="打开表数据"
                        onClick={(e) => {
                          e.stopPropagation();
                          openTab(
                            {
                              kind: 'sql-table',
                              title: tbl.table,
                              connectionId: tab.connectionId,
                              dbType: tab.dbType,
                              database,
                              schema: tbl.schema,
                              table: tbl.table,
                            },
                            true
                          );
                        }}
                        className="p-1 rounded hover:bg-[var(--cb-hover)] text-[var(--cb-muted)] hover:text-emerald-400"
                      >
                        <Table2 className="w-3 h-3" />
                      </button>
                      <button
                        title="设计表结构"
                        onClick={(e) => {
                          e.stopPropagation();
                          openTab(
                            {
                              kind: 'sql-designer',
                              title: `设计 · ${tbl.table}`,
                              connectionId: tab.connectionId,
                              dbType: tab.dbType,
                              database,
                              schema: tbl.schema,
                              table: tbl.table,
                            },
                            true
                          );
                        }}
                        className="p-1 rounded hover:bg-[var(--cb-hover)] text-[var(--cb-muted)] hover:text-amber-400"
                      >
                        <Wrench className="w-3 h-3" />
                      </button>
                    </div>
                  </div>

                  {/* Columns */}
                  <div className="py-1">
                    {tbl.columns.map((col) => {
                      const isFk = fkColumnSet.has(`${tbl.table}.${col.name}`);
                      return (
                        <div
                          key={col.name}
                          style={{ height: ROW_HEIGHT }}
                          className="flex items-center justify-between gap-2 px-2.5 text-[11px] font-mono-code hover:bg-[var(--cb-hover)]/60"
                        >
                          <span className="flex items-center gap-1.5 min-w-0 truncate">
                            {col.primaryKey ? (
                              <KeyRound className="w-3 h-3 text-amber-400 shrink-0" />
                            ) : isFk ? (
                              <Link2 className="w-3 h-3 text-cyan-400 shrink-0" />
                            ) : (
                              <span className="w-3 shrink-0" />
                            )}
                            <span
                              className={`truncate ${
                                col.primaryKey
                                  ? 'font-semibold text-amber-500 dark:text-amber-300'
                                  : isFk
                                    ? 'text-cyan-600 dark:text-cyan-300'
                                    : 'text-[var(--cb-text)]'
                              }`}
                            >
                              {col.name}
                            </span>
                          </span>
                          <span className="text-[10px] text-[var(--cb-muted)] shrink-0">
                            {col.type}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
    </div>
  );
};
