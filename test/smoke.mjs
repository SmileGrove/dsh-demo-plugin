// 冒烟测试：直接调用插件注册的工具 execute，跑通真实 API。
// 测的是打包产物 dist/index.js（发布什么就测什么）。
// 用法：先 pnpm run build，再 node test/smoke.mjs
import { apply, name } from '../dist/index.js'

const registered = []
const ctx = {
  tools: {
    register(def) {
      registered.push(def)
      return () => {}
    },
  },
}

apply(ctx, { days: 3, timeout: 10000 })
console.log(`plugin: ${name}, tools registered: ${registered.map(t => t.name).join(', ')}`)

// —— 输出值校验器（对齐 dsh 强制子集：type/properties/required/items/additionalProperties）——
function validate(value, schema, path, errors) {
  if (schema.type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      errors.push(`${path}: 期望 object，实际 ${value === null ? 'null' : typeof value}`)
      return
    }
    for (const key of schema.required ?? []) {
      if (!(key in value)) errors.push(`${path}.${key}: 缺少必填属性`)
    }
    const props = schema.properties ?? {}
    for (const [key, v] of Object.entries(value)) {
      if (!(key in props)) {
        if (schema.additionalProperties === false) errors.push(`${path}.${key}: 未声明且 additionalProperties=false`)
        continue
      }
      validate(v, props[key], `${path}.${key}`, errors)
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) { errors.push(`${path}: 期望 array`); return }
    value.forEach((item, i) => validate(item, schema.items ?? {}, `${path}[${i}]`, errors))
  } else if (schema.type === 'number' || schema.type === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`${path}: 期望 ${schema.type}，实际 ${JSON.stringify(value)}`)
    else if (schema.type === 'integer' && !Number.isInteger(value)) errors.push(`${path}: 期望整数`)
  } else if (schema.type === 'string') {
    if (typeof value !== 'string') errors.push(`${path}: 期望 string，实际 ${typeof value}`)
  }
}

function assertSchemaMatches(tool, args, value) {
  const errors = []
  validate(value, tool.output.schema, '$', errors)
  if (errors.length > 0) throw new Error(`输出值不符合声明 schema:\n${errors.join('\n')}`)
}

const byName = Object.fromEntries(registered.map(t => [t.name, t]))
const exec = { signal: new AbortController().signal }
let failed = 0

async function run(label, tool, args) {
  try {
    const value = await tool.execute(args, exec)
    assertSchemaMatches(tool, args, value)
    console.log(`\n=== ${label} ===`)
    console.log(tool.output.render(args, value)[0].text)
    // 校验 presentationMeta 与 presentResult 链路
    if (tool.output.presentationMeta) {
      const meta = tool.output.presentationMeta(args, value)
      const view = tool.presentResult?.(args, { isError: false, meta })
      console.log(`[meta.title] ${meta.title}`)
      console.log(`[view.title] ${view?.title}`)
    }
  } catch (error) {
    failed++
    console.log(`\n=== ${label} (预期/非预期错误) ===`)
    console.log(String(error))
  }
}

// 1. 唯一匹配：杭州（人口占优）
await run('weather_query region=杭州 days=3', byName.weather_query, { region: '杭州' })
// 2. 直辖市
await run('weather_query region=北京 days=2', byName.weather_query, { region: '北京', days: 2 })
// 3. 坐标入参（上海附近）
await run('weather_query coords=31.23,121.47', byName.weather_query, { latitude: 31.23, longitude: 121.47, days: 1 })
// 4. 歧义名称 → 应抛出候选清单错误
await run('weather_query region=朝阳（预期歧义错误）', byName.weather_query, { region: '朝阳' })
// 5. 不存在地区
await run('weather_query region=不存在的地方xyz（预期未找到错误）', byName.weather_query, { region: '不存在的地方xyz' })
// 6. 越界坐标
await run('weather_query coords=48.85,2.35 巴黎（预期越界错误）', byName.weather_query, { latitude: 48.85, longitude: 2.35 })
// 7. 参数校验：两者都传 / 都不传
await run('weather_query region+coords（预期参数错误）', byName.weather_query, { region: '杭州', latitude: 30, longitude: 120 })
await run('weather_query 无参数（预期参数错误）', byName.weather_query, {})
// 8. 候选检索
await run('weather_search_region query=朝阳', byName.weather_search_region, { query: '朝阳', count: 3 })
await run('weather_search_region query=黄山', byName.weather_search_region, { query: '黄山' })

console.log(failed > 0 ? `\n（其中 ${failed} 个用例以错误结束，含预期的错误路径）` : '\n全部用例无错误')
