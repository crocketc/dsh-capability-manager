import pricing from './vendor/pricing.cjs'

// DSH Usage 39bbf3688ac7673b9f5760609f4a910b3f6a3c1b.
// The pinned catalog and matching engine are distributed under the upstream MIT license.
const deepseekRoutes = new Set(['deepseek-official', 'deepseek-messages'])
const officialAliases = { 'deepseek-flash': 'deepseek-v4-flash', 'deepseek-pro': 'deepseek-v4-pro' }

export function quoteMonthly(selection, delta, contextTokens, providerPresent, now = Date.now()) {
  const version = pricing.catalog.version
  if (!selection?.model || !selection?.provider) return { status: '默认模型不可用', version }
  const { provider, model, serviceTier } = selection
  const result = { model: `${provider} / ${model}`, version }
  if (!providerPresent) return { ...result, status: '默认模型不可用' }
  if (provider === 'deepseek-account' || /(?:token-plan|coding|codex|subscription)/i.test(provider)) {
    return { ...result, status: '暂无适用费率' }
  }

  const isDeepSeek = deepseekRoutes.has(provider)
  const identity = {
    providerId: isDeepSeek ? 'deepseek-official' : provider,
    modelRaw: isDeepSeek ? officialAliases[model] ?? model : model,
    accountType: 'api',
  }
  const quote = pricing.priceUsage({ uncached: 1_000_000, contextTokens, serviceTier, time: now }, identity)
  if (!quote.ruleId || quote.pricing?.basis !== 'provider' || !Number.isFinite(quote.amount)) {
    return { ...result, status: pricing.providerFamilyOf(identity.providerId) === 'unknown' ? '暂无适用费率' : '默认模型不可用' }
  }
  const rule = pricing.RULES.find(item => item.id === quote.ruleId)
  const periods = rule?.timeOfUse ?? rule
  const rates = periods?.offPeak && periods?.peak && (rule.timeOfUse || Date.parse(rule.retrievedAt) < now)
    ? [periods.offPeak.uncached, periods.peak.uncached]
    : [quote.amount]
  if (rates.some(rate => !Number.isFinite(rate))) return { ...result, status: '暂无适用费率' }
  const values = rates.map(rate => rate * delta * 1500 / 1_000_000)
  return {
    ...result, status: 'priced', currency: quote.currency,
    minimum: Math.min(...values), maximum: Math.max(...values),
  }
}
