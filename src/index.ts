/**
 * dsh-cn-weather — 查询中国地区天气的 dsh 插件。
 *
 * 数据来源：Open-Meteo（免费、无需 API Key）
 *   - 地区检索: https://geocoding-api.open-meteo.com/v1/search
 *   - 天气预报: https://api.open-meteo.com/v1/forecast
 *
 * 注册两个工具：
 *   - weather_query        查询某个中国地区（名称或经纬度）的当前天气与数日预报
 *   - weather_search_region 检索中国地区候选（用于名称有歧义时让模型确认）
 */
import Schema from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'

// ---------------------------------------------------------------------------
// 类型（结构化，与 @deepseek-ai/dsh-tools 的 ToolDefinition 契约保持一致）
// ---------------------------------------------------------------------------

interface ContentBlockText {
  type: 'text'
  text: string
}

interface ToolOutputSpec {
  schema: Record<string, unknown>
  render(args: unknown, value: unknown): ContentBlockText[]
  presentationMeta?(args: unknown, value: unknown): unknown
}

interface ToolRunContext {
  readonly signal: AbortSignal
}

interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: ToolOutputSpec
  timeoutMs?: number
  isConcurrencySafe?(args: unknown): boolean
  execute(args: any, exec: ToolRunContext): Promise<unknown>
  presentCall?(args: any): { card: 'generic'; title: string; kind?: string; rawInput?: unknown } | undefined
  presentResult?(args: any, result: { isError: boolean; meta?: unknown }): { card: 'generic'; title?: string; content?: ContentBlockText[] } | undefined
}

interface ToolRegistry {
  register(definition: ToolDefinition): () => void
}

type PluginContext = Context & { tools: ToolRegistry }

interface WeatherConfig {
  days?: number
  timeout?: number
}

// ---------------------------------------------------------------------------
// 插件元信息与配置
// ---------------------------------------------------------------------------

export const name = 'cn-weather'

export const inject = ['tools']

export const Config = Schema.object({
  days: Schema.number().min(1).max(7).default(3).description('默认预报天数（1-7）'),
  timeout: Schema.number().min(2000).max(60000).default(10000).description('单次 HTTP 请求超时（毫秒）'),
})

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

const GEOCODING_URL = 'https://geocoding-api.open-meteo.com/v1/search'
const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast'
const DATA_SOURCE = 'Open-Meteo'

/** 中国大致经纬度范围（含南海），用于坐标入参校验。 */
const CN_BOUNDS = { minLat: 3, maxLat: 54, minLon: 73, maxLon: 136 } as const

/** WMO 天气代码 → 中文描述。 */
const WEATHER_TEXT: Record<number, string> = {
  0: '晴',
  1: '基本晴朗',
  2: '局部多云',
  3: '阴',
  45: '有雾',
  48: '雾凇（冻雾）',
  51: '毛毛雨（轻）',
  53: '毛毛雨（中）',
  55: '毛毛雨（浓）',
  56: '冻毛毛雨（轻）',
  57: '冻毛毛雨（浓）',
  61: '小雨',
  63: '中雨',
  65: '大雨',
  66: '冻雨（轻）',
  67: '冻雨（大）',
  71: '小雪',
  73: '中雪',
  75: '大雪',
  77: '雪粒',
  80: '小阵雨',
  81: '中阵雨',
  82: '强阵雨',
  85: '小阵雪',
  86: '大阵雪',
  95: '雷阵雨',
  96: '雷阵雨伴冰雹（轻）',
  99: '雷阵雨伴冰雹（大）',
}

const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const

const COMPASS_ZH = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'] as const

function weatherText(code: number | null | undefined): string {
  if (typeof code !== 'number') return '未知'
  return WEATHER_TEXT[code] ?? `天气代码 ${code}`
}

function compassOf(degrees: number): string {
  const index = Math.round(((degrees % 360) + 360) % 360 / 45) % 8
  return COMPASS_ZH[index]
}

function weekdayOf(date: string): string {
  const day = new Date(`${date}T12:00:00+08:00`).getDay()
  return WEEKDAY_ZH[day] ?? ''
}

// ---------------------------------------------------------------------------
// HTTP 访问（取消信号 + 超时）
// ---------------------------------------------------------------------------

async function fetchJson(url: string, signal: AbortSignal, timeoutMs: number): Promise<any> {
  const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) })
  if (!response.ok) {
    throw new Error(`${DATA_SOURCE} 请求失败：HTTP ${response.status}`)
  }
  return await response.json()
}

// ---------------------------------------------------------------------------
// 地区检索
// ---------------------------------------------------------------------------

export interface RegionCandidate {
  name: string
  province: string
  city: string
  latitude: number
  longitude: number
  population: number
}

function toCandidate(raw: any): RegionCandidate {
  return {
    name: String(raw.name ?? ''),
    province: String(raw.admin1 ?? ''),
    city: String(raw.admin2 ?? ''),
    latitude: Number(raw.latitude),
    longitude: Number(raw.longitude),
    population: Number(raw.population ?? 0),
  }
}

function toCnCandidates(results: unknown): RegionCandidate[] {
  if (!Array.isArray(results)) return []
  return results
    .filter((raw: any) => raw?.country_code === 'CN' && Number.isFinite(raw.latitude) && Number.isFinite(raw.longitude))
    .map(toCandidate)
}

function formatCandidate(c: RegionCandidate): string {
  const region = [c.province, c.city === c.province ? '' : c.city].filter(Boolean).join(' · ')
  return region ? `${c.name}（${region}）` : c.name
}

/**
 * 按（可能带后缀的）地区名检索中国地区。只保留 country_code = CN 的结果。
 * 唯一或人口显著占优的候选直接返回；否则抛出带候选清单的歧义错误。
 */
async function resolveRegion(query: string, signal: AbortSignal, timeoutMs: number): Promise<RegionCandidate> {
  const url = `${GEOCODING_URL}?name=${encodeURIComponent(query)}&count=10&language=zh&format=json`
  const data = await fetchJson(url, signal, timeoutMs)
  const cn = toCnCandidates(data?.results)
  if (cn.length === 0) {
    throw new Error(`未找到中国地区「${query}」。可先用 weather_search_region 检索候选名称。`)
  }
  if (cn.length === 1) return cn[0]
  const ranked = [...cn].sort((a, b) => b.population - a.population)
  const [top, runnerUp] = ranked
  // 人口显著占优（>=3 倍且 >= 20 万）视为明确归属，例如「杭州」vs 四川甘孜的小「杭州」。
  if (top.population >= 200_000 && top.population >= 3 * Math.max(runnerUp.population, 1)) {
    return top
  }
  const listing = ranked.slice(0, 5).map((c, i) => `${i + 1}. ${formatCandidate(c)}`).join('；')
  throw new Error(`「${query}」匹配到多个中国地区：${listing}。请用 weather_search_region 确认后，携带经纬度重试 weather_query。`)
}

/** 检索中国地区候选列表（不做消歧）。 */
async function searchRegions(query: string, count: number, signal: AbortSignal, timeoutMs: number): Promise<RegionCandidate[]> {
  const url = `${GEOCODING_URL}?name=${encodeURIComponent(query)}&count=${count * 3}&language=zh&format=json`
  const data = await fetchJson(url, signal, timeoutMs)
  return toCnCandidates(data?.results).slice(0, count)
}

// ---------------------------------------------------------------------------
// 天气查询
// ---------------------------------------------------------------------------

const CURRENT_FIELDS = [
  'temperature_2m',
  'apparent_temperature',
  'relative_humidity_2m',
  'weather_code',
  'wind_speed_10m',
  'wind_direction_10m',
  'precipitation',
].join(',')

const DAILY_FIELDS = [
  'weather_code',
  'temperature_2m_max',
  'temperature_2m_min',
  'precipitation_sum',
  'precipitation_probability_max',
  'wind_speed_10m_max',
].join(',')

interface WeatherValue {
  location: {
    name: string
    province: string
    city: string
    country: string
    latitude: number
    longitude: number
  }
  currentTime: string
  timezone: string
  current: {
    text: string
    temperatureC: number
    apparentC: number
    humidityPercent: number
    windKmh: number
    windDir: string
    precipitationMm: number
  }
  daily: Array<{
    date: string
    weekday: string
    text: string
    minC: number
    maxC: number
    precipProbabilityPercent?: number
    precipMm: number
    windKmhMax?: number
  }>
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function nullableNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

async function fetchWeather(
  location: { name: string; province: string; city: string; latitude: number; longitude: number },
  days: number,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<WeatherValue> {
  const url = `${FORECAST_URL}?latitude=${location.latitude}&longitude=${location.longitude}`
    + `&current=${CURRENT_FIELDS}&daily=${DAILY_FIELDS}`
    + `&timezone=Asia%2FShanghai&forecast_days=${days}`
  const data = await fetchJson(url, signal, timeoutMs)
  const current = data?.current
  if (current == null || !Array.isArray(data?.daily?.time)) {
    throw new Error(`${DATA_SOURCE} 返回了意外格式的数据`)
  }
  const time: string[] = data.daily.time
  const daily = time.map((date, i) => {
    const item: WeatherValue['daily'][number] = {
      date,
      weekday: weekdayOf(date),
      text: weatherText(data.daily.weather_code?.[i]),
      minC: num(data.daily.temperature_2m_min?.[i], NaN),
      maxC: num(data.daily.temperature_2m_max?.[i], NaN),
      precipMm: num(data.daily.precipitation_sum?.[i], 0),
      ...nullableNumber(data.daily.precipitation_probability_max?.[i]) !== undefined
        ? { precipProbabilityPercent: data.daily.precipitation_probability_max[i] }
        : {},
      ...nullableNumber(data.daily.wind_speed_10m_max?.[i]) !== undefined
        ? { windKmhMax: data.daily.wind_speed_10m_max[i] }
        : {},
    }
    return item
  })
  return {
    location: {
      name: location.name,
      province: location.province,
      city: location.city,
      country: '中国',
      latitude: location.latitude,
      longitude: location.longitude,
    },
    currentTime: String(current.time ?? ''),
    timezone: String(data.timezone ?? 'Asia/Shanghai'),
    current: {
      text: weatherText(current.weather_code),
      temperatureC: num(current.temperature_2m, NaN),
      apparentC: num(current.apparent_temperature, NaN),
      humidityPercent: num(current.relative_humidity_2m, NaN),
      windKmh: num(current.wind_speed_10m, NaN),
      windDir: compassOf(num(current.wind_direction_10m, 0)),
      precipitationMm: num(current.precipitation, 0),
    },
    daily,
  }
}

// ---------------------------------------------------------------------------
// 展示辅助
// ---------------------------------------------------------------------------

function locationLabel(value: WeatherValue): string {
  const region = [value.location.province, value.location.city === value.location.province ? '' : value.location.city]
    .filter(Boolean).join(' · ')
  return region ? `${value.location.name}（${region}）` : value.location.name
}

function renderWeather(value: WeatherValue): string {
  const lines: string[] = []
  lines.push(`${locationLabel(value)} · ${value.currentTime}（${value.timezone}）`)
  const c = value.current
  lines.push(
    `当前：${c.text} ${c.temperatureC}°C（体感 ${c.apparentC}°C），`
    + `湿度 ${c.humidityPercent}%，${c.windDir}风 ${c.windKmh} km/h，降水 ${c.precipitationMm} mm`,
  )
  if (value.daily.length > 0) {
    lines.push(`未来 ${value.daily.length} 天预报：`)
    for (const d of value.daily) {
      const parts = [
        `${d.date.slice(5)} ${d.weekday}`.trim(),
        d.text,
        `${d.minC}~${d.maxC}°C`,
        `降水概率 ${d.precipProbabilityPercent ?? '-'}%`,
        `降水量 ${d.precipMm} mm`,
      ]
      if (d.windKmhMax !== undefined) parts.push(`最大风 ${d.windKmhMax} km/h`)
      lines.push(`- ${parts.join('，')}`)
    }
  }
  lines.push(`数据来源：${DATA_SOURCE}`)
  return lines.join('\n')
}

function headlineOf(value: WeatherValue): string {
  const c = value.current
  return `${c.text} ${c.temperatureC}°C（体感 ${c.apparentC}°C），湿度 ${c.humidityPercent}%，未来 ${value.daily.length} 天：`
    + value.daily.map(d => `${d.date.slice(5)} ${d.text} ${d.minC}~${d.maxC}°C`).join('；')
}

function queryTitle(args: { region?: string; latitude?: number; longitude?: number }): string {
  if (typeof args?.region === 'string' && args.region.trim() !== '') return `查询天气：${args.region.trim()}`
  if (typeof args?.latitude === 'number' && typeof args?.longitude === 'number') {
    return `查询天气：${args.latitude.toFixed(2)}, ${args.longitude.toFixed(2)}`
  }
  return '查询天气'
}

// ---------------------------------------------------------------------------
// 输出 schema（dsh 强制 JSON Schema 子集）
// ---------------------------------------------------------------------------

const REGION_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['query', 'candidates'],
  properties: {
    query: { type: 'string' },
    source: { type: 'string' },
    candidates: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'province', 'city', 'latitude', 'longitude', 'population'],
        properties: {
          name: { type: 'string' },
          province: { type: 'string' },
          city: { type: 'string' },
          latitude: { type: 'number' },
          longitude: { type: 'number' },
          population: { type: 'integer' },
        },
      },
    },
  },
} as const

const WEATHER_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['location', 'currentTime', 'timezone', 'current', 'daily'],
  properties: {
    source: { type: 'string' },
    location: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'province', 'city', 'country', 'latitude', 'longitude'],
      properties: {
        name: { type: 'string' },
        province: { type: 'string' },
        city: { type: 'string' },
        country: { type: 'string' },
        latitude: { type: 'number' },
        longitude: { type: 'number' },
      },
    },
    currentTime: { type: 'string' },
    timezone: { type: 'string' },
    current: {
      type: 'object',
      additionalProperties: false,
      required: ['text', 'temperatureC', 'apparentC', 'humidityPercent', 'windKmh', 'windDir', 'precipitationMm'],
      properties: {
        text: { type: 'string' },
        temperatureC: { type: 'number' },
        apparentC: { type: 'number' },
        humidityPercent: { type: 'number' },
        windKmh: { type: 'number' },
        windDir: { type: 'string' },
        precipitationMm: { type: 'number' },
      },
    },
    daily: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['date', 'weekday', 'text', 'minC', 'maxC', 'precipMm'],
        properties: {
          date: { type: 'string' },
          weekday: { type: 'string' },
          text: { type: 'string' },
          minC: { type: 'number' },
          maxC: { type: 'number' },
          precipProbabilityPercent: { type: 'number' },
          precipMm: { type: 'number' },
          windKmhMax: { type: 'number' },
        },
      },
    },
  },
} as const

// ---------------------------------------------------------------------------
// 工具注册
// ---------------------------------------------------------------------------

function regionArgsAreValid(args: any): boolean {
  const hasRegion = typeof args?.region === 'string' && args.region.trim() !== ''
  const hasCoords = typeof args?.latitude === 'number' && typeof args?.longitude === 'number'
  return (hasRegion ? 1 : 0) + (hasCoords ? 1 : 0) === 1
}

function clampDays(value: unknown, fallback: number): number {
  const days = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback
  return Math.min(7, Math.max(1, days))
}

export function apply(ctx: PluginContext, config: WeatherConfig = {}) {
  const defaultDays = clampDays(config.days, 3)
  const timeoutMs = typeof config.timeout === 'number' && config.timeout >= 2000 ? config.timeout : 10_000

  // ---- weather_query：查天气 -------------------------------------------------
  ctx.tools.register({
    name: 'weather_query',
    description: '查询中国地区的当前天气与未来数日预报。传入地区名（如「北京」「杭州」「朝阳区」）'
      + '或经纬度二选一；地区名有歧义时会返回候选提示，可配合 weather_search_region 使用。',
    parameters: {
      type: 'object',
      properties: {
        region: { type: 'string', description: '中国地区名称，如「北京」「杭州」「三亚」。与经纬度二选一。' },
        latitude: { type: 'number', description: '纬度（与 longitude 一起使用，替代地区名）。' },
        longitude: { type: 'number', description: '经度（与 latitude 一起使用，替代地区名）。' },
        days: { type: 'integer', description: '预报天数，1-7，默认 3。' },
      },
    },
    output: {
      schema: WEATHER_VALUE_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderWeather(value as WeatherValue) }],
      presentationMeta: (_args, value) => {
        const v = value as WeatherValue
        return { title: `${v.location.name} · ${v.current.text} ${v.current.temperatureC}°C`, headline: headlineOf(v) }
      },
    },
    timeoutMs: timeoutMs * 2,
    isConcurrencySafe: () => true,
    presentCall: (args) => ({ card: 'generic', title: queryTitle(args), kind: 'fetch', rawInput: args }),
    presentResult: (_args, result) => {
      if (result.isError) return undefined
      const meta = result.meta as { title?: string; headline?: string } | undefined
      if (meta?.title === undefined || meta?.headline === undefined) return undefined
      return { card: 'generic', title: meta.title, content: [{ type: 'text', text: meta.headline }] }
    },
    async execute(args, exec) {
      if (!regionArgsAreValid(args)) {
        throw new Error('weather_query 需要且只需要一个定位方式：region（地区名）或 latitude + longitude（经纬度）。')
      }
      const days = clampDays(args.days, defaultDays)
      let location: { name: string; province: string; city: string; latitude: number; longitude: number }
      if (typeof args.region === 'string') {
        const found = await resolveRegion(args.region.trim(), exec.signal, timeoutMs)
        location = { name: found.name, province: found.province, city: found.city, latitude: found.latitude, longitude: found.longitude }
      } else {
        const { latitude, longitude } = args as { latitude: number; longitude: number }
        const inside = latitude >= CN_BOUNDS.minLat && latitude <= CN_BOUNDS.maxLat
          && longitude >= CN_BOUNDS.minLon && longitude <= CN_BOUNDS.maxLon
        if (!inside) {
          throw new Error(`坐标（${latitude}, ${longitude}）超出中国范围，本插件只服务中国地区。`)
        }
        location = { name: `${latitude.toFixed(2)}, ${longitude.toFixed(2)}`, province: '', city: '', latitude, longitude }
      }
      const value = await fetchWeather(location, days, exec.signal, timeoutMs)
      return { ...value, source: DATA_SOURCE }
    },
  })

  // ---- weather_search_region：地区候选检索 ------------------------------------
  ctx.tools.register({
    name: 'weather_search_region',
    description: '按名称检索中国地区候选列表（名称、省市、经纬度、人口），用于 weather_query 遇到重名歧义时确认目标地区。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '地区名称关键词，如「朝阳」「杭州」。' },
        count: { type: 'integer', description: '返回候选数量上限，1-10，默认 5。' },
      },
      required: ['query'],
    },
    output: {
      schema: REGION_VALUE_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: (value as { candidates: RegionCandidate[] }).candidates.length === 0
          ? '没有匹配的中国地区。'
          : (value as { candidates: RegionCandidate[] }).candidates
            .map((c, i) => `${i + 1}. ${formatCandidate(c)}（${c.latitude.toFixed(3)}, ${c.longitude.toFixed(3)}，人口 ${c.population}）`)
            .join('\n'),
      }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    presentCall: (args) => ({ card: 'generic', title: `检索地区：${args?.query ?? ''}`, kind: 'search' }),
    async execute(args, exec) {
      if (typeof args?.query !== 'string' || args.query.trim() === '') {
        throw new Error('weather_search_region 需要非空的 query 参数。')
      }
      const count = Math.min(10, Math.max(1, Math.round(typeof args.count === 'number' ? args.count : 5)))
      const candidates = await searchRegions(args.query.trim(), count, exec.signal, timeoutMs)
      return { query: args.query.trim(), candidates, source: DATA_SOURCE }
    },
  })
}
