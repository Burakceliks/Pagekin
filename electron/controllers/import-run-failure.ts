import { ignoreFailureSync } from '../../src/shared/ignore-failure'
import { app } from 'electron'
import { importFailureRecordOf, knownAppErrorMessage, registeredErrorCode } from '../../src/i18n/app-errors'
import { errorLocaleForRun, resolveLocale, translate } from '../../src/i18n/core'
import type { ErrorDisplayLocale, Locale } from '../../src/i18n/types'
import { failureCode, type WireFailure } from '../../src/shared/failure'
import { getMainLocale, mainErrorDisplayLocale } from '../i18n'
import { ImportRunRepository } from '../repositories/import-run-repository'

const IPC_PREFIX = /^Error invoking remote method '[^']+': /u
const CLASS_PREFIX = /^[A-Za-z]*Error: /u
const ERROR_CODE = /^[A-Z][A-Z0-9_]*$/u

export interface ImportRunFailure {
  error: string
  errorCode: string
  /** 只在码已登记时带；没登记的码由渲染端照旧读 errorCode。 */
  failure?: WireFailure
}

function rawReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.trim().replace(IPC_PREFIX, '').replace(CLASS_PREFIX, '')
}

/**
 * 导入对话框与导入运行卡片原样显示主进程交来的 error。
 * 所以在 IPC 边界按导入运行的界面语言写成说明：登记过的码用 app-errors 的文案；没登记的码（导入运行、收据与来源的
 * 完整性校验，以及效果收据提交时生成来源复核交出的 GENERATION_IMPORT_* 等）给带码的通用说明，原码放在 errorCode。
 * 不是码的（已按语言写好的说明）返回 undefined，由调用方照旧交出。
 * 语言可以传函数，只在认出码时才去查，免得查语言本身的失败盖住原来的报错。
 */
export function explainImportRunFailure(error: unknown, locale: Locale | (() => Locale)): ImportRunFailure | undefined {
  const code = rawReason(error)
  if (!ERROR_CODE.test(code)) return undefined
  const resolved = importErrorLocale(typeof locale === 'function' ? locale() : locale)
  const known = knownAppErrorMessage(resolved, code)
  const wire = known ? failureCode(code) : undefined
  return {
    error: known ?? translate(resolved, 'error.importRunCheckFailed', { code }),
    errorCode: code,
    ...(wire ? { failure: { code: wire } } : {}),
  }
}

/** 导入运行只存登记码，不存原文；没登记的码存通用码（#942）。 */
export function importRunFailureOf(error: unknown): WireFailure {
  const code = failureCode(registeredErrorCode(error))
  return importFailureRecordOf(code ? { code } : undefined)
}

/** 导入的运行语言来自请求或运行记录，界面语言取主进程配置。 */
export function importErrorLocale(runLocale: Locale): ErrorDisplayLocale {
  return errorLocaleForRun(runLocale, mainErrorDisplayLocale(app.getLocale()))
}

/** 说明用的语言：请求自带的导入语言优先，其次是导入运行记下的语言，都没有时用应用界面语言。 */
export function importRunLocale(runId?: unknown, requestedLocale?: unknown): Locale {
  if (requestedLocale === 'zh-CN' || requestedLocale === 'en-US') return requestedLocale
  if (typeof runId === 'string') {
    const locale = ignoreFailureSync(`Failed to read locale for import run ${runId}`, () => ImportRunRepository.get(runId)?.locale)
    if (locale) return locale
  }
  try {
    return getMainLocale(app.getLocale())
  } catch {
    // 全局设置还读不出来时按系统语言说明，不让查语言的失败盖住导入本身的报错。
    return resolveLocale(app.getLocale())
  }
}
