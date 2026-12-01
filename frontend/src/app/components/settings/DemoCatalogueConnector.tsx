"use client";

import { useEffect, useState } from "react";
import { BookOpen } from "lucide-react";
import { PillButtonUI, ToggleSwitchUI } from "@mike/ui";
import type { DemoCatalogueSettings } from "@mike/contracts";
import { PERSONAL_WORKSPACE } from "@/app/contexts/WorkspaceContext";
import { useRequestOwner } from "@/app/hooks/useRequestOwner";
import { getDemoCatalogueSettings, updateDemoCatalogueSettings, type DemoCatalogueSettingsUpdate } from "@/app/lib/mikeApi";
import { notifyError, userFacingApiError } from "@/app/lib/userFacingError";
import { Modal } from "../modals/Modal";
import { FieldLabel, FormTextInput } from "../ui/form-field";
import { ConnectorCard } from "./ConnectorCard";

const CONNECTOR_NAME = "Harvey Labs examples";

export function useDemoCatalogueConnector(workspace: string | undefined) {
    const { capture, key } = useRequestOwner(workspace);
    const [snapshot, setSnapshot] = useState<{ key: string; settings: DemoCatalogueSettings } | null>(null);
    const [failed, setFailed] = useState<string | null>(null);
    const [attempt, setAttempt] = useState(0);
    const [pending, setPending] = useState<string | null>(null);
    const offered = !!workspace && workspace !== PERSONAL_WORKSPACE;
    const settings = offered && snapshot && snapshot.key === key ? snapshot.settings : null;

    useEffect(() => {
        if (!offered || !workspace) return;
        const controller = new AbortController();
        const isCurrent = capture();
        if (!isCurrent()) return;
        getDemoCatalogueSettings(workspace, controller.signal).then((next) => {
            if (!controller.signal.aborted && isCurrent()) {
                setSnapshot({ key, settings: next });
                setFailed(null);
            }
        }).catch(() => {
            if (!controller.signal.aborted && isCurrent()) setFailed(key);
        });
        return () => controller.abort();
    }, [attempt, capture, key, offered, workspace]);

    const save = async (update: DemoCatalogueSettingsUpdate) => {
        if (!workspace || !offered) return false;
        const isCurrent = capture();
        if (!isCurrent()) return false;
        setPending(key);
        try {
            const next = await updateDemoCatalogueSettings(workspace, update, isCurrent);
            if (!isCurrent()) return false;
            setSnapshot({ key, settings: next });
            return true;
        } finally {
            if (isCurrent()) setPending(null);
        }
    };

    return {
        key,
        offered,
        settings,
        loading: offered && settings === null && failed !== key,
        failed: offered && failed === key,
        busy: pending === key,
        retry: () => { setFailed(null); setAttempt((current) => current + 1); },
        save,
    };
}

type Connector = ReturnType<typeof useDemoCatalogueConnector>;

export function DemoCatalogueConnector({ connector }: { connector: Connector }) {
    const [settingsOpen, setSettingsOpen] = useState(false);
    const { settings, busy, save } = connector;
    if (connector.failed) return (
        <ConnectorCard
            name={CONNECTOR_NAME}
            detail="Settings could not be loaded."
            icon={<BookOpen className="h-5 w-5" aria-hidden="true" />}
            action={<PillButtonUI tone="white" size="sm" onClick={connector.retry}>Try again</PillButtonUI>}
        />
    );
    if (!settings) return null;
    const canOpen = settings.canManage || settings.canConfigure;
    const toggle = async (enabled: boolean) => {
        try {
            await save({ enabled });
        } catch (error) {
            notifyError(error, { action: "change the example catalogue" });
        }
    };

    return (
        <>
            <ConnectorCard
                name={CONNECTOR_NAME}
                detail={settings.configured ? "Browse and start example projects." : "This catalogue needs an installation connection."}
                icon={<BookOpen className="h-5 w-5" aria-hidden="true" />}
                onOpen={canOpen ? () => setSettingsOpen(true) : undefined}
                action={!settings.configured && settings.canConfigure ? (
                    <PillButtonUI tone="white" size="sm" disabled={busy} onClick={() => setSettingsOpen(true)}>Configure</PillButtonUI>
                ) : (
                    <ToggleSwitchUI
                        checked={settings.enabled}
                        aria-label="Enable Harvey Labs examples"
                        disabled={busy || !settings.canManage || (!settings.configured && !settings.enabled)}
                        onCheckedChange={(enabled) => void toggle(enabled)}
                    />
                )}
            />
            {settingsOpen && <CatalogueConnectorSettings settings={settings} busy={busy} save={save} onClose={() => setSettingsOpen(false)} />}
        </>
    );
}

function CatalogueConnectorSettings({ settings, busy, save, onClose }: {
    settings: DemoCatalogueSettings;
    busy: boolean;
    save: Connector["save"];
    onClose: () => void;
}) {
    const [baseUrl, setBaseUrl] = useState(settings.baseUrl ?? "");
    const [readKey, setReadKey] = useState("");
    const [error, setError] = useState<string | null>(null);
    const url = baseUrl.trim() || null;
    const key = readKey.trim();
    const changed = url !== settings.baseUrl || !!key;

    const submit = async () => {
        if (!settings.canConfigure || busy || !changed) return;
        setError(null);
        try {
            const saved = await save({ ...(url !== settings.baseUrl ? { baseUrl: url } : {}), ...(key ? { readKey: key } : {}) });
            if (saved) onClose();
        } catch (failure) {
            setError(userFacingApiError(failure, "The catalogue connection could not be saved."));
        }
    };

    return (
        <Modal
            open
            breadcrumbs={["Connectors", CONNECTOR_NAME]}
            size="sm"
            className="h-auto min-h-52"
            onClose={() => { if (!busy) onClose(); }}
            primaryAction={settings.canConfigure ? {
                label: "Save", disabled: busy || !changed, onClick: () => void submit(),
            } : { label: "Close", onClick: onClose }}
        >
            <div data-modal-scroll="vertical" className="min-h-0 space-y-4 overflow-y-auto pb-4 text-sm">
                {settings.canConfigure ? (
                    <>
                        <div>
                            <FieldLabel htmlFor="catalogue-base-url">Catalogue URL</FieldLabel>
                            <FormTextInput id="catalogue-base-url" type="url" value={baseUrl} disabled={busy} onChange={(event) => setBaseUrl(event.target.value)} />
                        </div>
                        <div>
                            <FieldLabel htmlFor="catalogue-read-key">Installation read key</FieldLabel>
                            <FormTextInput
                                id="catalogue-read-key"
                                type="password"
                                autoComplete="new-password"
                                value={readKey}
                                placeholder={settings.configured ? "Enter a new key to replace the saved key" : undefined}
                                disabled={busy}
                                onChange={(event) => setReadKey(event.target.value)}
                            />
                        </div>
                    </>
                ) : (
                    <p>{settings.managed ? "The catalogue connection is managed by the installation." : "An installation administrator can configure the catalogue connection."}</p>
                )}
                {error && <p role="alert" className="text-red-600">{error}</p>}
            </div>
        </Modal>
    );
}
