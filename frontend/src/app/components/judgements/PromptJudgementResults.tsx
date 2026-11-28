"use client";

import { useEffect, useState } from "react";
import { modelDisplayName } from "@mike/client";
import { PillButtonUI } from "@mike/ui";
import type { Judgement, JudgementDetail, PromptRubric } from "@mike/contracts";
import { getJudgement, listPromptJudgements } from "@/app/lib/mikeApi";
import { TABLE_CHECKBOX_CLASS } from "../shared/TablePrimitive";
import { Modal } from "../modals/Modal";
import { formatJudgementCost, JudgementDialog, JUDGEMENT_STATUS } from "./JudgementDialog";

export function PromptJudgementResults({ projectId, promptId, promptTitle, onClose, onChanged }: {
    projectId: string;
    promptId: string;
    promptTitle: string;
    onClose: () => void;
    onChanged: () => void;
}) {
    const [rows, setRows] = useState<Judgement[] | null>(null);
    const [loadFailed, setLoadFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [selection, setSelection] = useState<string[]>([]);
    const [showDetail, setShowDetail] = useState<string | null>(null);
    const [comparing, setComparing] = useState(false);

    useEffect(() => {
        const controller = new AbortController();
        listPromptJudgements(projectId, promptId, controller.signal).then((judgements) => {
            if (!controller.signal.aborted) {
                setRows(judgements);
                setSelection((current) => current.filter((id) => judgements.some((row) => row.id === id)));
            }
        }).catch(() => {
            if (!controller.signal.aborted) setLoadFailed(true);
        });
        return () => controller.abort();
    }, [attempt, projectId, promptId]);

    const refresh = () => {
        setLoadFailed(false);
        setAttempt((current) => current + 1);
    };

    if (showDetail) {
        return <JudgementDialog
            key={showDetail}
            projectId={projectId}
            target={{ judgementId: showDetail }}
            onClose={() => setShowDetail(null)}
            onChanged={() => { onChanged(); refresh(); }}
        />;
    }

    return (
        <Modal
            open
            size="xl"
            onClose={comparing ? () => setComparing(false) : onClose}
            breadcrumbs={["Prompts", promptTitle, comparing ? "Compare results" : "Results"]}
            primaryAction={comparing
                ? { label: "Back to results", onClick: () => setComparing(false) }
                : { label: "Compare selected", disabled: selection.length !== 2, onClick: () => setComparing(true) }}
        >
            <div data-modal-scroll="vertical" className="min-h-0 flex-1 overflow-y-auto">
            {comparing ? (
                <CompareJudgements projectId={projectId} leftId={selection[0]} rightId={selection[1]} />
            ) : (
                <div className="space-y-3 py-1 text-sm">
                    {!rows && !loadFailed && <p role="status">Loading results…</p>}
                    {loadFailed && (
                        <div className="flex items-center justify-between gap-3">
                            <p role="status">Results could not be loaded.</p>
                            <PillButtonUI tone="white" size="sm" onClick={refresh}>Try again</PillButtonUI>
                        </div>
                    )}
                    {rows?.length === 0 && <p>No judgements for this prompt yet.</p>}
                    {!!rows?.length && (
                        <div className="overflow-x-auto">
                            <table className="w-full border-collapse text-left text-xs">
                                <thead className="text-gray-600">
                                    <tr className="border-b border-gray-200">
                                        <th scope="col" className="p-2">Compare</th>
                                        <th scope="col" className="p-2">Answer model</th>
                                        <th scope="col" className="p-2">Score</th>
                                        <th scope="col" className="p-2">Status</th>
                                        <th scope="col" className="p-2">Cost</th>
                                        <th scope="col" className="p-2">Started</th>
                                        <th scope="col" className="p-2">Started by</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {rows.map((row) => {
                                        const model = row.answerModel ? modelDisplayName(row.answerModel) : "Unknown model";
                                        const selected = selection.includes(row.id);
                                        const date = new Date(row.createdAt).toLocaleString();
                                        const percentage = row.criteriaTotal > 0 ? Math.round(row.passed * 100 / row.criteriaTotal) : 0;
                                        return (
                                            <tr key={row.id} className="border-b border-gray-200 last:border-0">
                                                <td className="p-2">
                                                    <input
                                                        type="checkbox"
                                                        aria-label={`Compare ${model}, ${date}`}
                                                        checked={selected}
                                                        disabled={selection.length === 2 && !selected}
                                                        className={TABLE_CHECKBOX_CLASS}
                                                        onChange={() => setSelection((current) => selected
                                                            ? current.filter((id) => id !== row.id)
                                                            : [...current, row.id])}
                                                    />
                                                </td>
                                                <td className="p-2">
                                                    <button type="button" className="rounded text-left font-medium underline underline-offset-2" onClick={() => setShowDetail(row.id)}>
                                                        {model}
                                                    </button>
                                                    {row.latestRubricVersion !== null && row.latestRubricVersion !== row.rubricVersion && (
                                                        <p className="mt-1 text-gray-500">Rubric changed since</p>
                                                    )}
                                                </td>
                                                <td className="whitespace-nowrap p-2">
                                                    {row.passed}/{row.criteriaTotal} ({percentage}%)
                                                    {row.status === "completed" && row.criteriaTotal > 0 && row.passed === row.criteriaTotal && (
                                                        <p className="text-green-700">All pass</p>
                                                    )}
                                                </td>
                                                <td className="p-2">{JUDGEMENT_STATUS[row.status]}</td>
                                                <td className="p-2">{formatJudgementCost(row.cost)}</td>
                                                <td className="p-2"><time dateTime={row.createdAt}>{date}</time></td>
                                                <td className="p-2">{row.startedByName ?? "Unavailable"}</td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    )}
                </div>
            )}
            </div>
        </Modal>
    );
}

type Criterion = PromptRubric["criteria"][number];

function criterionSignature(criterion: Criterion) {
    return JSON.stringify([criterion.title, criterion.passCondition, criterion.externalId, criterion.deliverables]);
}

function comparisonRows(left: PromptRubric, right: PromptRubric) {
    // Different versions have different IDs. Pair only unchanged criteria so
    // the displayed verdicts refer to the same requirement on each side.
    const sameVersion = left.id === right.id;
    const key = (criterion: Criterion) => sameVersion ? criterion.id : criterionSignature(criterion);
    const available = new Map<string, Criterion[]>();
    for (const criterion of [...right.criteria].reverse()) {
        const signature = key(criterion);
        const bucket = available.get(signature);
        if (bucket) bucket.push(criterion);
        else available.set(signature, [criterion]);
    }
    const pairedIds = new Set<string>();
    const pairs: { left?: Criterion; right?: Criterion }[] = left.criteria.map((criterion) => {
        const other = available.get(key(criterion))?.pop();
        if (other) pairedIds.add(other.id);
        return { left: criterion, right: other };
    });
    return pairs.concat(right.criteria.filter(({ id }) => !pairedIds.has(id)).map((criterion) => ({ right: criterion })));
}

function CompareJudgements({ projectId, leftId, rightId }: { projectId: string; leftId: string; rightId: string }) {
    const [details, setDetails] = useState<[JudgementDetail, JudgementDetail] | null>(null);
    const [loadFailed, setLoadFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [limit, setLimit] = useState(50);

    useEffect(() => {
        const controller = new AbortController();
        Promise.all([getJudgement(projectId, leftId, controller.signal), getJudgement(projectId, rightId, controller.signal)])
            .then((loaded) => { if (!controller.signal.aborted) setDetails(loaded); })
            .catch(() => { if (!controller.signal.aborted) setLoadFailed(true); });
        return () => controller.abort();
    }, [attempt, leftId, projectId, rightId]);

    if (loadFailed) return (
        <div className="flex items-center justify-between gap-3 text-sm">
            <p role="status">Comparison could not be loaded.</p>
            <PillButtonUI tone="white" size="sm" onClick={() => { setLoadFailed(false); setAttempt((current) => current + 1); }}>Try again</PillButtonUI>
        </div>
    );
    if (!details) return <p role="status" className="text-sm">Loading comparison…</p>;
    const [left, right] = details;
    const rows = comparisonRows(left.rubric, right.rubric);
    const leftResults = new Map(left.results.map((result) => [result.criterionId, result]));
    const rightResults = new Map(right.results.map((result) => [result.criterionId, result]));
    const columnLabel = (detail: JudgementDetail) => (
        <>
            <span>{detail.judgement.answerModel ? modelDisplayName(detail.judgement.answerModel) : "Unknown model"}</span>
            <span className="block font-normal text-gray-600">Rubric version {detail.rubric.version}</span>
        </>
    );

    return (
        <section aria-label="Criterion comparison" className="space-y-3 text-sm">
            {left.rubric.version !== right.rubric.version && <p>These judgements used different rubric versions.</p>}
            <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                    <thead>
                        <tr className="border-b border-gray-200">
                            <th scope="col" className="p-2">Criterion</th>
                            <th scope="col" className="p-2">{columnLabel(left)}</th>
                            <th scope="col" className="p-2">{columnLabel(right)}</th>
                        </tr>
                    </thead>
                    <tbody>
                        {rows.slice(0, limit).map((row) => (
                            <tr key={row.left?.id ?? row.right?.id} className="border-b border-gray-200 last:border-0 align-top">
                                <th scope="row" className="w-1/3 p-2 font-medium">
                                    <span>{row.left?.title ?? row.right?.title}</span>
                                    <details className="mt-1 font-normal text-gray-600">
                                        <summary className="cursor-pointer">Pass condition</summary>
                                        <p className="mt-1 whitespace-pre-wrap">{row.left?.passCondition ?? row.right?.passCondition}</p>
                                    </details>
                                </th>
                                <td className="w-1/3 p-2"><ComparisonResult result={row.left && leftResults.get(row.left.id)} criterion={row.left} /></td>
                                <td className="w-1/3 p-2"><ComparisonResult result={row.right && rightResults.get(row.right.id)} criterion={row.right} /></td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            {rows.length > limit && <PillButtonUI tone="white" size="sm" onClick={() => setLimit((current) => current + 50)}>Show more criteria</PillButtonUI>}
        </section>
    );
}

function ComparisonResult({ criterion, result }: { criterion: Criterion | undefined; result: JudgementDetail["results"][number] | undefined }) {
    if (!criterion) return <span>Absent from rubric</span>;
    const verdict = result?.verdict === "pass" ? "Pass" : result?.verdict === "fail" ? "Fail" : "Not judged";
    return (
        <div>
            <p className="font-medium">{verdict}</p>
            {result?.reasoning && <p className="mt-1 whitespace-pre-wrap">{result.reasoning}</p>}
        </div>
    );
}
