import { Area, AreaChart, Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'

export interface MetricChartSpec {
  kind: 'area' | 'bar'
  unit: 'kobo' | 'count' | 'percent'
  series: { key: string; label: string }[]
  points: Record<string, string | number>[]
}

/** ₦1.2M, ₦45K, ₦900: short enough for a chart axis. */
export function compactNaira(kobo: number) {
  const naira = kobo / 100
  if (Math.abs(naira) >= 1_000_000_000) return `₦${(naira / 1_000_000_000).toFixed(1)}B`
  if (Math.abs(naira) >= 1_000_000) return `₦${(naira / 1_000_000).toFixed(1)}M`
  if (Math.abs(naira) >= 1_000) return `₦${(naira / 1_000).toFixed(0)}K`
  return `₦${Math.round(naira)}`
}

const formatValue = (unit: MetricChartSpec['unit'], value: number) => (unit === 'kobo' ? compactNaira(value) : unit === 'percent' ? `${value}%` : String(value))
const COLORS = ['var(--color-teal)', 'var(--color-amber)', 'var(--color-ink)']

function Tip({ active, payload, label, unit, series }: { active?: boolean; payload?: { dataKey: string; value: number }[]; label?: string; unit: MetricChartSpec['unit']; series: MetricChartSpec['series'] }) {
  if (!active || !payload?.length) return null
  return (
    <div className="rounded-md border border-line bg-white px-3 py-2 shadow-sm">
      <p className="text-xs font-medium text-ink">{label}</p>
      {payload.map((entry) => (
        <p key={entry.dataKey} className="mt-1 font-mono text-xs text-ink/70">
          {series.find((s) => s.key === entry.dataKey)?.label ?? entry.dataKey}: {formatValue(unit, Number(entry.value))}
        </p>
      ))}
    </div>
  )
}

/** One chart for every kind of figure the dashboard can show. */
export function MetricChart({ spec }: { spec: MetricChartSpec }) {
  const empty = spec.points.every((point) => spec.series.every((s) => Number(point[s.key] ?? 0) === 0))
  const axis = { fill: 'var(--color-ink)', fillOpacity: 0.5, fontSize: 11 }
  const margin = { top: 8, right: 12, left: 0, bottom: 0 }

  return (
    <div className="relative h-56 w-full">
      {empty && <p className="absolute inset-0 z-10 flex items-center justify-center text-sm text-ink/40">Nothing to show yet</p>}
      <ResponsiveContainer width="100%" height="100%">
        {spec.kind === 'area' ? (
          <AreaChart data={spec.points} margin={margin}>
            <CartesianGrid stroke="var(--color-line)" strokeDasharray="3 3" vertical={false} />
            <XAxis dataKey="label" tick={axis} tickLine={false} axisLine={false} />
            <YAxis tick={axis} tickLine={false} axisLine={false} width={48} tickFormatter={(v: number) => formatValue(spec.unit, v)} allowDecimals={false} />
            <Tooltip content={<Tip unit={spec.unit} series={spec.series} />} />
            {spec.series.map((s, i) => (
              <Area key={s.key} type="monotone" dataKey={s.key} stroke={COLORS[i % COLORS.length]} fill={COLORS[i % COLORS.length]} fillOpacity={0.12} strokeWidth={2} />
            ))}
          </AreaChart>
        ) : (
          <BarChart data={spec.points} margin={margin}>
            <CartesianGrid stroke="var(--color-line)" strokeDasharray="3 3" vertical={false} />
            <XAxis dataKey="label" tick={axis} tickLine={false} axisLine={false} interval={0} />
            <YAxis tick={axis} tickLine={false} axisLine={false} width={48} tickFormatter={(v: number) => formatValue(spec.unit, v)} allowDecimals={false} domain={spec.unit === 'percent' ? [0, 100] : undefined} />
            <Tooltip content={<Tip unit={spec.unit} series={spec.series} />} cursor={{ fill: 'var(--color-ink)', fillOpacity: 0.04 }} />
            {spec.series.map((s, i) => (
              <Bar key={s.key} dataKey={s.key} fill={COLORS[i % COLORS.length]} radius={[4, 4, 0, 0]} maxBarSize={36} />
            ))}
          </BarChart>
        )}
      </ResponsiveContainer>
    </div>
  )
}
