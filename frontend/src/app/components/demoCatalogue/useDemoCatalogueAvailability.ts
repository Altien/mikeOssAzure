"use client";

import { useEffect, useState } from "react";
import { PERSONAL_WORKSPACE, useWorkspace } from "@/app/contexts/WorkspaceContext";
import { useRequestOwner } from "@/app/hooks/useRequestOwner";
import { getDemoCatalogueStatus } from "@/app/lib/mikeApi";

export function useDemoCatalogueAvailability() {
    const { workspaceId } = useWorkspace();
    const workspace = workspaceId && workspaceId !== PERSONAL_WORKSPACE ? workspaceId : null;
    const { capture, key } = useRequestOwner(workspace ?? undefined);
    const [known, setKnown] = useState<{ key: string; enabled: boolean } | null>(null);

    useEffect(() => {
        if (!workspace) return;
        const controller = new AbortController();
        const isCurrent = capture();
        if (!isCurrent()) return;
        getDemoCatalogueStatus(workspace, controller.signal).then(({ enabled }) => {
            if (!controller.signal.aborted && isCurrent()) setKnown({ key, enabled });
        }).catch(() => {
            // The Projects list is usable even if the catalogue cannot answer.
            if (!controller.signal.aborted && isCurrent()) setKnown({ key, enabled: false });
        });
        return () => controller.abort();
    }, [capture, key, workspace]);

    const enabled = !!workspace && !!known && known.key === key && known.enabled;
    return { workspace, enabled, loading: !!workspace && known?.key !== key };
}
