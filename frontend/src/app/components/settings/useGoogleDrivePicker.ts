"use client";

import { useCallback, useState, useRef, useEffect } from "react";
import {
  createGoogleDrivePickerSession,
} from "@/app/lib/mikeApi";
import { useRequestOwner } from "@/app/hooks/useRequestOwner";
import { useWorkspace } from "@/app/contexts/WorkspaceContext";
import { openGoogleDrivePicker } from "@/app/lib/googlePicker";
import { userFacingApiError } from "@/app/lib/userFacingError";

/**
 * "Add files from Google Drive": fetch a short-lived token, open Google's
 * Picker, and describe the outcome in one plain sentence. Picking is itself
 * the grant, so there is nothing to save afterwards.
 *
 * `workspace` is the workspace whose Drive connection is used ("personal"
 * or an organization id): the one the files are being added for.
 *
 * A failure becomes the status message.
 */
export function useGoogleDrivePicker(workspace?: string) {
  const owner = useRequestOwner();
  const { workspaceId } = useWorkspace();
  const abort = useRef<AbortController | null>(null);
  useEffect(() => { setMessage(null); return () => abort.current?.abort(); }, [owner.key]);
  const [message, setMessage] = useState<string | null>(null);

  const addFiles = useCallback(async () => {
    const isCurrent = owner.capture();
    if (!isCurrent() || (workspace ?? "personal") !== (workspaceId ?? "personal")) return;
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setMessage(null);
    try {
      const picked = await openGoogleDrivePicker(
        await createGoogleDrivePickerSession(workspace, isCurrent),
        { isCurrent, signal: controller.signal },
      );
      if (!isCurrent() || controller.signal.aborted) return;
      setMessage(
        picked.length
          ? `Added ${picked.length} ${picked.length === 1 ? "file" : "files"}. Mike can now search and read them.`
          : "No files added.",
      );
    } catch (error) {
      if (!isCurrent() || controller.signal.aborted) return;
      // Dev divergence (sync-log: f81661be): dev has no MFA step-up retry flow
      // on this page (Entra owns MFA), so a failure becomes the status message
      // like every other error, as upstream now does.
      setMessage(
        userFacingApiError(
          error,
          "Google Drive could not be opened. Try again.",
        ),
      );
    }
  }, [owner.capture, workspace, workspaceId]);

  return { addFiles, message };
}
