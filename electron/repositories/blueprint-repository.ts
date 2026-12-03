/**
 * BlueprintRepository — 章节蓝图 (blueprints 表)
 *
 * 取代旧的 chapter-repository.ts，管理章节的规划元数据。
 */
import { ignoreFailureSync } from '../../src/shared/ignore-failure'
import { createHash } from 'node:crypto'
import type { BlueprintForPreflight } from '../../src/shared/consistency-preflight'

import { getProjectDb, getCurrentProjectPath } from '../database'
import { readPortableRuntimeFreeze } from '../services/portable-runtime-freeze'
import { ensureBaselineBlueprintTables } from '../migrations/baseline-blueprint-schema'
import { findCharacterProposalEvidence } from '../services/character-proposal-service'
import { proveCharacterProposal } from '../services/generation-character-proposal-proof'
import { GenerationRunRepository } from './generation-run-repository'
import { importBlueprintBatchCommitted, prepareImportsForBlueprintClearWithinTransaction } from './import-run-repository'
import type { BlueprintNewCharacterCandidate } from '../../src/shared/blueprint-semantic-contract'

/** 蓝图行类型（DB 蛇形命名） */
export interface BlueprintRow {
    chapter_number: number
    title: string
    role: string | null
    purpose: string | null
    key_events: string | null
    characters: string | null
    suspense_hook: string | null
    user_guidance: string | null
    notes: string | null
    notes_updated_at: string | null
    created_at: string
    updated_at: string
}

/** 前端使用的驼峰接口 */
export interface BlueprintData {
    chapterNumber: number
    title: string
    role: string
    purpose: string
    keyEvents: string
    characters: string[]
    /** Important recurring characters first introduced by this blueprint. */
    newCharacterCandidates?: BlueprintNewCharacterCandidate[]
    /**
     * Relationship payload from the just-generated blueprint. It is not part
     * of the editable blueprints table; an atomic range commit retains it in
     * the immutable operation receipt so character sync can be replayed.
     */
    relationshipHints?: unknown
    /** 只出现在回执里：fill-empty 没有改动这一章，提示要往前找真正写入它的回执。 */
    retainedByFillEmpty?: true
    suspenseHook: string
    userGuidance: string
    notes: string
    notesUpdatedAt: string
}

export type BlueprintRangeCommitMode = 'full' | 'replace-range'

export interface BlueprintRangeCommitRequest {
    authorRecovery?: { sourceHandle: import('../../src/services/generation/generation-runtime').MainGenerationRunHandle; leaseEpoch: string }
    /** Optional while legacy import consumers await S06D/S12; generated planning supplies it. */
    generationRunHandle?: import('../../src/services/generation/generation-runtime').MainGenerationRunHandle
    generationRequestedRange?: { startChapter: number; endChapter: number }
    mode: BlueprintRangeCommitMode
    operationId: string
    startChapter: number
    endChapter: number
    blueprints: BlueprintData[]
}

export interface BlueprintRangeCommitReceipt {
    authorEdit?: import('../../src/shared/generation-owner-contract').BlueprintAuthorEditReceipt
    generationProgress?: import('../../src/shared/generation-owner-contract').DirectoryGenerationProgress
    mode: BlueprintRangeCommitMode
    operationId: string
    payloadHash: string
    idempotent: boolean
    startChapter: number
    endChapter: number
    chapterNumbers: number[]
    snapshot: BlueprintData[]
    /** Frozen generation facts required to replay character-candidate sync. */
    characterSyncInput: BlueprintData[]
    /** Durable post-commit work item; it survives renderer/app restarts. */
    characterSyncOperation: BlueprintCharacterSyncOperation
}

export interface BlueprintCharacterSyncCompletionReceipt {
    blueprintCommitOperationId: string
    operationId: string
    status: 'committed' | 'already-satisfied' | 'proposal-staged'
    proposalReceipt?: import('../../src/shared/character-proposal').CharacterProposalStageEvidence
    /** Hash/revision evidence only; the authoritative roster snapshot stays in its fact tables. */
    rosterReceipt?: {
        operationId: string
        payloadHash: string
        revision: number
        idempotent: boolean
    }
}

export interface BlueprintCharacterSyncOperation {
    operationId: string
    blueprintCommitOperationId: string
    blueprintCommitPayloadHash: string
    status: 'pending' | 'completed'
    startChapter: number
    endChapter: number
    characterSyncInput: BlueprintData[]
    completionReceipt?: BlueprintCharacterSyncCompletionReceipt
    createdAt: string
    updatedAt: string
    completedAt?: string
}

interface BlueprintCommitOperationRow {
    operation_id: string
    payload_hash: string
    mode: BlueprintRangeCommitMode
    start_chapter: number
    end_chapter: number
    character_sync_input: string
}

interface BlueprintCharacterSyncOperationRow {
    operation_id: string
    blueprint_commit_operation_id: string
    blueprint_commit_payload_hash: string
    status: 'pending' | 'completed'
    start_chapter: number
    end_chapter: number
    character_sync_input: string
    completion_receipt: string | null
    created_at: string
    updated_at: string
    completed_at: string | null
}

function parseCharacters(raw: string | null): string[] {
    if (raw === null) return []
    try { return JSON.parse(raw) } catch { return [] }
}

function rowToData(row: BlueprintRow): BlueprintData {
    return {
        chapterNumber: row.chapter_number,
        title: row.title,
        role: row.role ?? '',
        purpose: row.purpose ?? '',
        keyEvents: row.key_events ?? '',
        characters: parseCharacters(row.characters),
        suspenseHook: row.suspense_hook ?? '',
        userGuidance: row.user_guidance ?? '',
        notes: row.notes ?? '',
        notesUpdatedAt: row.notes_updated_at ?? '',
    }
}

function requireProjectDb(): NonNullable<ReturnType<typeof getProjectDb>> {
    const db = getProjectDb()
    if (!db) throw new Error('PROJECT_NOT_OPEN')
    return db
}

function ensureBlueprintCommitSchema(db: NonNullable<ReturnType<typeof getProjectDb>>): void {
    ensureBaselineBlueprintTables(db)
    db.exec(`
      INSERT OR IGNORE INTO blueprint_character_sync_operations (
        operation_id,
        blueprint_commit_operation_id,
        blueprint_commit_payload_hash,
        start_chapter,
        end_chapter,
        character_sync_input
      )
      SELECT
        'blueprint-sync-' || operation_id,
        operation_id,
        payload_hash,
        start_chapter,
        end_chapter,
        character_sync_input
      FROM blueprint_commit_operations;
    `)
}

/** Caller owns the surrounding transaction when composing a multi-fact project clear. */
export function clearBlueprintFactsWithinTransaction(
    db: NonNullable<ReturnType<typeof getProjectDb>>,
): void {
    ensureBlueprintCommitSchema(db)
    const hasImports = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='import_runs'").get()
    const kept = hasImports ? prepareImportsForBlueprintClearWithinTransaction() : []
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='generation_runs'").get()) {
        const freeze = readPortableRuntimeFreeze(getCurrentProjectPath())
        const runs = new GenerationRunRepository(() => db, Date.now, (table, recordId) => freeze.isFrozen(table, recordId))
        runs.retireBlueprintRecoveryWithinTransaction()
        runs.retireImportBlueprintRunsWithinTransaction(slot => hasImports && importBlueprintBatchCommitted(slot))
    }
    const notKept = `NOT IN (SELECT value FROM json_each(?))`
    db.prepare(`DELETE FROM blueprint_character_sync_operations WHERE blueprint_commit_operation_id ${notKept}`).run(JSON.stringify(kept))
    db.prepare(`DELETE FROM blueprint_commit_operations WHERE operation_id ${notKept}`).run(JSON.stringify(kept))
    db.prepare('DELETE FROM blueprints').run()
}

function characterSyncOperationId(blueprintCommitOperationId: string): string {
    return `blueprint-sync-${blueprintCommitOperationId}`
}

function canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalize)
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
            .filter(([, entry]) => entry !== undefined)
            .sort(([left], [right]) => left.localeCompare(right, 'en-US'))
            .map(([key, entry]) => [key, canonicalize(entry)]),
    )
}

function commitPayloadHash(request: BlueprintRangeCommitRequest): string {
    return createHash('sha256').update(JSON.stringify(canonicalize({
        mode: request.mode,
        startChapter: request.startChapter,
        endChapter: request.endChapter,
        blueprints: request.blueprints,
    }))).digest('hex')
}

function assertExactRange(request: BlueprintRangeCommitRequest): void {
    const { operationId, startChapter, endChapter, blueprints } = request
    if (!operationId.trim()) throw new Error('BLUEPRINT_OPERATION_ID_REQUIRED')
    if (request.mode !== 'full' && request.mode !== 'replace-range') {
        throw new Error('BLUEPRINT_COMMIT_MODE_INVALID')
    }
    if (
        !Number.isInteger(startChapter)
        || !Number.isInteger(endChapter)
        || startChapter < 1
        || endChapter < startChapter
    ) {
        throw new Error('BLUEPRINT_COMMIT_RANGE_INVALID')
    }
    if (request.mode === 'full' && startChapter !== 1) {
        throw new Error('BLUEPRINT_COMMIT_RANGE_INVALID')
    }

    const expectedNumbers = Array.from(
        { length: endChapter - startChapter + 1 },
        (_, index) => startChapter + index,
    )
    const actualNumbers = blueprints.map(item => item.chapterNumber)
    if (
        actualNumbers.length !== expectedNumbers.length
        || new Set(actualNumbers).size !== actualNumbers.length
        || expectedNumbers.some(chapterNumber => !actualNumbers.includes(chapterNumber))
    ) {
        throw new Error('BLUEPRINT_COMMIT_RANGE_INCOMPLETE')
    }
}

function readRange(db: NonNullable<ReturnType<typeof getProjectDb>>, startChapter: number, endChapter: number): BlueprintData[] {
    return (db.prepare(`
      SELECT * FROM blueprints
      WHERE chapter_number BETWEEN ? AND ?
      ORDER BY chapter_number ASC
    `).all(startChapter, endChapter) as BlueprintRow[]).map(rowToData)
}

function readExactRange(
    db: NonNullable<ReturnType<typeof getProjectDb>>,
    request: Pick<BlueprintRangeCommitRequest, 'mode' | 'operationId' | 'startChapter' | 'endChapter'>,
): BlueprintData[] {
    const snapshot = readRange(db, request.startChapter, request.endChapter)
    assertExactRange({ ...request, blueprints: snapshot })
    return snapshot
}

/** 提交之后作者可以改、可以删这些章的蓝图，所以快照取当前还在的行，不要求范围完整。 */
function committedOperationReceipt(
    db: NonNullable<ReturnType<typeof getProjectDb>>,
    operation: BlueprintCommitOperationRow,
    idempotent: boolean,
): BlueprintRangeCommitReceipt {
    const characterSyncInput = readCharacterSyncInput(operation)
    const snapshot = snapshotWithCharacterSyncFacts(
        readRange(db, operation.start_chapter, operation.end_chapter),
        characterSyncInput,
    )
    const characterSyncOperation = readCharacterSyncOperation(db, characterSyncOperationId(operation.operation_id))
    if (!characterSyncOperation) throw new Error('BLUEPRINT_CHARACTER_SYNC_OPERATION_MISSING')
    assertAuthoritativeCharacterSyncCompletion(db, characterSyncOperation)
    return {
        mode: operation.mode,
        operationId: operation.operation_id,
        payloadHash: operation.payload_hash,
        idempotent,
        startChapter: operation.start_chapter,
        endChapter: operation.end_chapter,
        chapterNumbers: snapshot.map(blueprint => blueprint.chapterNumber),
        snapshot,
        characterSyncInput,
        characterSyncOperation,
    }
}

function readCharacterSyncInput(row: BlueprintCommitOperationRow): BlueprintData[] {
    let parsed: unknown
    try {
        parsed = JSON.parse(row.character_sync_input)
    } catch {
        throw new Error('BLUEPRINT_COMMIT_RECEIPT_INVALID')
    }
    if (!Array.isArray(parsed)) throw new Error('BLUEPRINT_COMMIT_RECEIPT_INVALID')
    return parsed as BlueprintData[]
}

function parseCharacterSyncInput(serialized: string): BlueprintData[] {
    let parsed: unknown
    try {
        parsed = JSON.parse(serialized)
    } catch {
        throw new Error('BLUEPRINT_CHARACTER_SYNC_INPUT_INVALID')
    }
    if (!Array.isArray(parsed)) throw new Error('BLUEPRINT_CHARACTER_SYNC_INPUT_INVALID')
    return parsed as BlueprintData[]
}

function parseCompletionReceipt(
    serialized: string | null,
): BlueprintCharacterSyncCompletionReceipt | undefined {
    if (serialized === null) return undefined
    let parsed: unknown
    try {
        parsed = JSON.parse(serialized)
    } catch {
        throw new Error('BLUEPRINT_CHARACTER_SYNC_RECEIPT_INVALID')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('BLUEPRINT_CHARACTER_SYNC_RECEIPT_INVALID')
    }
    return parsed as BlueprintCharacterSyncCompletionReceipt
}

function rowToCharacterSyncOperation(
    row: BlueprintCharacterSyncOperationRow,
): BlueprintCharacterSyncOperation {
    const completionReceipt = parseCompletionReceipt(row.completion_receipt)
    if (row.status === 'pending' && completionReceipt) {
        throw new Error('BLUEPRINT_CHARACTER_SYNC_STATE_INVALID')
    }
    if (row.status === 'completed' && !completionReceipt) {
        throw new Error('BLUEPRINT_CHARACTER_SYNC_STATE_INVALID')
    }
    return {
        operationId: row.operation_id,
        blueprintCommitOperationId: row.blueprint_commit_operation_id,
        blueprintCommitPayloadHash: row.blueprint_commit_payload_hash,
        status: row.status,
        startChapter: row.start_chapter,
        endChapter: row.end_chapter,
        characterSyncInput: parseCharacterSyncInput(row.character_sync_input),
        ...(completionReceipt ? { completionReceipt } : {}),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        ...(row.completed_at ? { completedAt: row.completed_at } : {}),
    }
}

function readCharacterSyncOperation(
    db: NonNullable<ReturnType<typeof getProjectDb>>,
    operationId: string,
): BlueprintCharacterSyncOperation | null {
    const row = db.prepare(`
      SELECT
        operation_id,
        blueprint_commit_operation_id,
        blueprint_commit_payload_hash,
        status,
        start_chapter,
        end_chapter,
        character_sync_input,
        completion_receipt,
        created_at,
        updated_at,
        completed_at
      FROM blueprint_character_sync_operations
      WHERE operation_id = ?
    `).get(operationId) as BlueprintCharacterSyncOperationRow | undefined
    return row ? rowToCharacterSyncOperation(row) : null
}

function authoritativeCharacterSyncCompletionReceipt(
    db: NonNullable<ReturnType<typeof getProjectDb>>,
    operation: BlueprintCharacterSyncOperation,
): BlueprintCharacterSyncCompletionReceipt {
    const proposalReceipt = findCharacterProposalEvidence(db, { kind: 'directory', operationId: operation.operationId },
      (projectId, source) => proveCharacterProposal(db, new GenerationRunRepository(() => db), projectId, source, false, () => {}))
    return { blueprintCommitOperationId: operation.blueprintCommitOperationId, operationId: operation.operationId, status: 'proposal-staged', proposalReceipt }
}

function assertAuthoritativeCharacterSyncCompletion(
    db: NonNullable<ReturnType<typeof getProjectDb>>,
    operation: BlueprintCharacterSyncOperation,
): void {
    if (operation.status !== 'completed' || !operation.completionReceipt) return
    const authoritative = authoritativeCharacterSyncCompletionReceipt(db, operation)
    if (
        JSON.stringify(canonicalize(operation.completionReceipt))
        !== JSON.stringify(canonicalize(authoritative))
    ) {
        throw new Error('BLUEPRINT_CHARACTER_SYNC_RECEIPT_MISMATCH')
    }
}

function snapshotWithCharacterSyncFacts(
    persisted: readonly BlueprintData[],
    characterSyncInput: readonly BlueprintData[],
): BlueprintData[] {
    const inputByChapter = new Map(
        characterSyncInput.map(blueprint => [blueprint.chapterNumber, blueprint] as const),
    )
    return persisted.map((blueprint) => {
        const input = inputByChapter.get(blueprint.chapterNumber)
        if (!input) return blueprint
        return {
            ...blueprint,
            ...(input.relationshipHints === undefined ? {} : { relationshipHints: input.relationshipHints }),
            ...(input.newCharacterCandidates === undefined
                ? {}
                : { newCharacterCandidates: input.newCharacterCandidates }),
        }
    })
}

const AUTHOR_FIELD_GROUPS = [
    { content: 'userGuidance', companions: [] },
    { content: 'notes', companions: ['notesUpdatedAt'] },
] as const

function withExistingAuthorFields(blueprint: BlueprintData, existing: BlueprintData | undefined): BlueprintData {
    const authorFields = AUTHOR_FIELD_GROUPS.flatMap(({ content, companions }) => {
        const source = blueprint[content] ? blueprint : existing
        return [content, ...companions].map(key => [key, source?.[key] || ''] as const)
    })
    return { ...blueprint, ...Object.fromEntries(authorFields) }
}

function samePersistedBlueprint(left: BlueprintData, right: BlueprintData): boolean {
    return left.chapterNumber === right.chapterNumber
        && left.title === right.title
        && left.role === right.role
        && left.purpose === right.purpose
        && left.keyEvents === right.keyEvents
        && JSON.stringify(left.characters) === JSON.stringify(right.characters)
        && left.suspenseHook === right.suspenseHook
        && left.userGuidance === right.userGuidance
        && left.notes === right.notes
        && left.notesUpdatedAt === right.notesUpdatedAt
}

/** 这两列由定稿写入，不是规划内容。 */
function planningContent(blueprint: BlueprintData): BlueprintData {
    return { ...blueprint, notes: '', notesUpdatedAt: '' }
}

export class BlueprintRepository {
    /** 获取所有蓝图（按章节号排序） */
    static getAll(db = requireProjectDb()): BlueprintData[] {

        const rows = db.prepare(
            'SELECT * FROM blueprints ORDER BY chapter_number ASC'
        ).all() as BlueprintRow[]

        return rows.map(rowToData)
    }

    /** 返回判定函数：这一章现在的规划内容是否就是 afterMs 之后某次正式提交写进去的那份。committed_at 只到秒，同一秒不算。 */
    static commitMatcherAfter(range: { from: number; to: number }, afterMs: number, db = requireProjectDb()): (chapterNumber: number) => boolean {
        const operations = db.prepare(`
          SELECT start_chapter, end_chapter, character_sync_input FROM blueprint_commit_operations
          WHERE start_chapter <= ? AND end_chapter >= ? AND CAST(strftime('%s', committed_at) AS INTEGER) * 1000 > ?
        `).all(range.to, range.from, afterMs) as BlueprintCommitOperationRow[]
        const commits = operations.flatMap(operation => {
            let committed: BlueprintData[]
            try { committed = readCharacterSyncInput(operation) } catch { return [] }
            const written = new Map<unknown, BlueprintData>()
            for (const item of committed) if (!written.has(item?.chapterNumber)) written.set(item?.chapterNumber, item)
            return [{ from: operation.start_chapter, to: operation.end_chapter, written }]
        })
        const read = db.prepare('SELECT * FROM blueprints WHERE chapter_number = ?')
        return chapterNumber => {
            const row = read.get(chapterNumber) as BlueprintRow | undefined
            if (!row) return false
            const current = rowToData(row)
            return commits.some(({ from, to, written }) => {
                const item = from <= chapterNumber && chapterNumber <= to ? written.get(chapterNumber) : undefined
                return !!item && samePersistedBlueprint(planningContent(current), planningContent(item))
            })
        }
    }

    /**
     * 被检查的内容和回执不同的章不返回：提示不再代表作者的安排。比的是传入的内容，写章前它可能是未保存的表单。
     * 按 rowid 而不是 committed_at 排序：后者只到秒，且排在回执正文之后的列，排序要读穿整份回执。
     */
    static committedRelationshipHints(blueprints: readonly BlueprintForPreflight[], db = requireProjectDb()): Record<number, unknown> {
        const covering = db.prepare(`
          SELECT operation_id FROM blueprint_commit_operations
          WHERE start_chapter <= @chapter AND end_chapter >= @chapter
          ORDER BY rowid DESC
        `).pluck()
        const readOperation = db.prepare('SELECT * FROM blueprint_commit_operations WHERE operation_id = ?')
        const receipts = new Map<string, Map<unknown, BlueprintData>>()
        const receipt = (operationId: string) => {
            const cached = receipts.get(operationId)
            if (cached) return cached
            const written = new Map<unknown, BlueprintData>()
            ignoreFailureSync(`Failed to read blueprint commit receipt ${operationId}`, () => {
                for (const item of readCharacterSyncInput(readOperation.get(operationId) as BlueprintCommitOperationRow)) written.set(item?.chapterNumber, item)
            })
            receipts.set(operationId, written)
            return written
        }
        const hints: Record<number, unknown> = {}
        for (const blueprint of blueprints) {
            const chapter = blueprint.chapterNumber
            const operationId = (covering.all({ chapter }) as string[]).find(id => !receipt(id).get(chapter)?.retainedByFillEmpty)
            const item = operationId === undefined ? undefined : receipt(operationId).get(chapter)
            if (item?.relationshipHints === undefined) continue
            if (samePersistedBlueprint(planningContent({ ...blueprint, notesUpdatedAt: '' }), planningContent(item))) hints[chapter] = item.relationshipHints
        }
        return hints
    }

    /** 获取单个蓝图 */
    static getByChapter(chapterNumber: number): BlueprintData | null {
        const db = requireProjectDb()

        const row = db.prepare(
            'SELECT * FROM blueprints WHERE chapter_number = ?'
        ).get(chapterNumber) as BlueprintRow | undefined

        return row ? rowToData(row) : null
    }

    /** 获取蓝图总数 */
    static count(): number {
        const db = requireProjectDb()

        const row = db.prepare(
            'SELECT COUNT(*) as cnt FROM blueprints'
        ).get() as { cnt: number }

        return row.cnt
    }

    /** 插入或更新蓝图 */
    static upsert(data: BlueprintData, db = requireProjectDb()): void {

        db.prepare(`
      INSERT INTO blueprints (
        chapter_number, title, role, purpose, key_events, characters,
        suspense_hook, user_guidance, notes, notes_updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chapter_number) DO UPDATE SET
        title = excluded.title,
        role = excluded.role,
        purpose = excluded.purpose,
        key_events = excluded.key_events,
        characters = excluded.characters,
        suspense_hook = excluded.suspense_hook,
        user_guidance = excluded.user_guidance,
        notes = excluded.notes,
        notes_updated_at = excluded.notes_updated_at,
        updated_at = datetime('now')
    `).run(
            data.chapterNumber,
            data.title,
            data.role,
            data.purpose,
            data.keyEvents,
            JSON.stringify(data.characters),
            data.suspenseHook,
            data.userGuidance,
            data.notes,
            data.notesUpdatedAt,
        )
    }

    /** 批量插入/更新蓝图（事务） */
    static upsertMany(items: BlueprintData[]): void {
        const db = requireProjectDb()

        const tx = db.transaction(() => {
            for (const item of items) {
                BlueprintRepository.upsert(item)
            }
        })
        tx()
    }

    /** Pure read-back of the operation ledger and its currently bound range/sync evidence. */
    static getCommittedRangeOperation(operationId: string, db = requireProjectDb()): BlueprintRangeCommitReceipt | null {
        if (!operationId.trim()) throw new Error('BLUEPRINT_OPERATION_ID_REQUIRED')
        ensureBlueprintCommitSchema(db)
        const operation = db.prepare(`
          SELECT operation_id, payload_hash, mode, start_chapter, end_chapter, character_sync_input
          FROM blueprint_commit_operations
          WHERE operation_id = ?
        `).get(operationId) as BlueprintCommitOperationRow | undefined
        return operation ? committedOperationReceipt(db, operation, false) : null
    }

    /**
     * 完整逻辑范围只提交一次，并在同一事务内回读验证后返回收据。
     * fill-empty 在提交事务里重读：此刻已有蓝图的章保持原样，只写还没有蓝图的章。
     */
    static commitRange(
        request: BlueprintRangeCommitRequest,
        assertGenerationSources?: () => void,
        db = requireProjectDb(),
        fill: 'replace' | 'fill-empty' = 'replace',
    ): BlueprintRangeCommitReceipt {
        assertExactRange(request)
        ensureBlueprintCommitSchema(db)
        const payloadHash = commitPayloadHash(request)
        const tx = db.transaction(() => {
            const existingOperation = db.prepare(`
              SELECT operation_id, payload_hash, mode, start_chapter, end_chapter, character_sync_input
              FROM blueprint_commit_operations
              WHERE operation_id = ?
            `).get(request.operationId) as BlueprintCommitOperationRow | undefined
            if (existingOperation) {
                if (existingOperation.payload_hash !== payloadHash) {
                    throw new Error('BLUEPRINT_OPERATION_CONFLICT')
                }
                return committedOperationReceipt(db, existingOperation, true)
            }

            // An acknowledged operation is read-only on replay. New effects must
            // revalidate frozen sources inside this same write transaction.
            assertGenerationSources?.()
            if (request.mode === 'full') {
                db.prepare(
                    'DELETE FROM blueprints WHERE chapter_number < ? OR chapter_number > ?',
                ).run(request.startChapter, request.endChapter)
            }
            const existingByChapter = new Map((db.prepare(
                'SELECT * FROM blueprints WHERE chapter_number BETWEEN ? AND ?',
            ).all(request.startChapter, request.endChapter) as BlueprintRow[]).map(row => [row.chapter_number, rowToData(row)] as const))
            const kept = (chapterNumber: number) => fill === 'fill-empty' && existingByChapter.has(chapterNumber)
            const blueprints = request.blueprints.map(blueprint => (
                kept(blueprint.chapterNumber)
                    ? existingByChapter.get(blueprint.chapterNumber)!
                    : withExistingAuthorFields(blueprint, existingByChapter.get(blueprint.chapterNumber))
            ))
            for (const blueprint of blueprints) {
                if (!kept(blueprint.chapterNumber)) BlueprintRepository.upsert(blueprint, db)
            }

            const persisted = readExactRange(db, request)

            const expectedByChapter = new Map(
                blueprints.map(blueprint => [blueprint.chapterNumber, blueprint] as const),
            )
            for (const saved of persisted) {
                const expected = expectedByChapter.get(saved.chapterNumber)
                if (!expected || !samePersistedBlueprint(saved, expected)) {
                    throw new Error('BLUEPRINT_COMMIT_READ_BACK_FAILED')
                }
            }

            const characterSyncInput = blueprints.map(blueprint => (
                kept(blueprint.chapterNumber) ? { ...blueprint, retainedByFillEmpty: true as const } : blueprint
            ))
            db.prepare(`
              INSERT INTO blueprint_commit_operations (
                operation_id, payload_hash, mode, start_chapter, end_chapter, character_sync_input
              ) VALUES (?, ?, ?, ?, ?, ?)
            `).run(
                request.operationId,
                payloadHash,
                request.mode,
                request.startChapter,
                request.endChapter,
                JSON.stringify(characterSyncInput),
            )
            const syncOperationId = characterSyncOperationId(request.operationId)
            db.prepare(`
              INSERT INTO blueprint_character_sync_operations (
                operation_id,
                blueprint_commit_operation_id,
                blueprint_commit_payload_hash,
                start_chapter,
                end_chapter,
                character_sync_input
              ) VALUES (?, ?, ?, ?, ?, ?)
            `).run(
                syncOperationId,
                request.operationId,
                payloadHash,
                request.startChapter,
                request.endChapter,
                JSON.stringify(characterSyncInput),
            )
            const snapshot = snapshotWithCharacterSyncFacts(persisted, characterSyncInput)
            const characterSyncOperation = readCharacterSyncOperation(db, syncOperationId)
            if (!characterSyncOperation) throw new Error('BLUEPRINT_CHARACTER_SYNC_OPERATION_MISSING')

            return {
                mode: request.mode,
                operationId: request.operationId,
                payloadHash,
                idempotent: false,
                startChapter: request.startChapter,
                endChapter: request.endChapter,
                chapterNumbers: snapshot.map(blueprint => blueprint.chapterNumber),
                snapshot,
                characterSyncInput,
                characterSyncOperation,
            }
        })
        return tx.immediate()
    }

    /** 只补当前没有蓝图的章，已有的章不动。补的是提交时记下的那份，角色同步的证据才对得上。 */
    static fillMissingChapters(blueprints: readonly BlueprintData[], db = requireProjectDb()): void {
        const exists = db.prepare('SELECT 1 FROM blueprints WHERE chapter_number = ?').pluck()
        for (const blueprint of blueprints) {
            if (!exists.get(blueprint.chapterNumber)) BlueprintRepository.upsert(blueprint, db)
        }
    }

    /** Lists durable post-commit work that can be resumed after an app restart. */
    static listPendingCharacterSyncOperations(): BlueprintCharacterSyncOperation[] {
        const db = requireProjectDb()
        ensureBlueprintCommitSchema(db)
        const rows = db.prepare(`
          SELECT
            operation_id,
            blueprint_commit_operation_id,
            blueprint_commit_payload_hash,
            status,
            start_chapter,
            end_chapter,
            character_sync_input,
            completion_receipt,
            created_at,
            updated_at,
            completed_at
          FROM blueprint_character_sync_operations
          WHERE status = 'pending'
          ORDER BY created_at ASC, operation_id ASC
        `).all() as BlueprintCharacterSyncOperationRow[]
        return rows.map(rowToCharacterSyncOperation)
    }

    static getCharacterSyncOperation(operationId: string): BlueprintCharacterSyncOperation | null {
        if (!operationId.trim()) throw new Error('BLUEPRINT_CHARACTER_SYNC_OPERATION_ID_REQUIRED')
        const db = requireProjectDb()
        ensureBlueprintCommitSchema(db)
        const operation = readCharacterSyncOperation(db, operationId)
        if (operation) assertAuthoritativeCharacterSyncCompletion(db, operation)
        return operation
    }

    static completeCharacterSyncOperation(
        operationId: string,
    ): BlueprintCharacterSyncOperation {
        if (!operationId.trim()) throw new Error('BLUEPRINT_CHARACTER_SYNC_OPERATION_ID_REQUIRED')
        const db = requireProjectDb()
        ensureBlueprintCommitSchema(db)
        const tx = db.transaction(() => {
            const operation = readCharacterSyncOperation(db, operationId)
            if (!operation) throw new Error('BLUEPRINT_CHARACTER_SYNC_OPERATION_MISSING')
            if (operation.status === 'completed') {
                assertAuthoritativeCharacterSyncCompletion(db, operation)
                return operation
            }
            const completionReceipt = authoritativeCharacterSyncCompletionReceipt(db, operation)
            const result = db.prepare(`
              UPDATE blueprint_character_sync_operations
              SET
                status = 'completed',
                completion_receipt = ?,
                completed_at = datetime('now'),
                updated_at = datetime('now')
              WHERE operation_id = ? AND status = 'pending'
            `).run(JSON.stringify(canonicalize(completionReceipt)), operationId)
            if (result.changes !== 1) throw new Error('BLUEPRINT_CHARACTER_SYNC_READ_BACK_FAILED')
            const completed = readCharacterSyncOperation(db, operationId)
            if (!completed || completed.status !== 'completed' || !completed.completionReceipt) {
                throw new Error('BLUEPRINT_CHARACTER_SYNC_READ_BACK_FAILED')
            }
            assertAuthoritativeCharacterSyncCompletion(db, completed)
            return completed
        })
        return tx()
    }

    /** 删除蓝图 */
    static delete(chapterNumber: number): void {
        const db = requireProjectDb()

        db.prepare('DELETE FROM blueprints WHERE chapter_number = ?').run(chapterNumber)
    }

    /** 删除所有章节蓝图 */
    static clearAll(): void {
        const db = requireProjectDb()
        const tx = db.transaction(() => {
            clearBlueprintFactsWithinTransaction(db)
        })
        tx()
    }

    /** 仅更新 notes 字段 */
    static updateNotes(chapterNumber: number, notes: string, db = requireProjectDb()): boolean {

        const result = db.prepare(`
      UPDATE blueprints
      SET notes = ?, notes_updated_at = datetime('now'), updated_at = datetime('now')
      WHERE chapter_number = ?
    `).run(notes, chapterNumber)
        return result.changes > 0
    }
}
