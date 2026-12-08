// Operator command: print the support credential for an active grant, once.
//
//   pnpm support:credential <tenant-id> <grant-id>      (stamp: node dist/scripts/supportGrantCredential.js …)
//
// Stands in for the control plane's hand-off (docs/prd/support-access, issue
// 008). Only the credential's hash is stored, so it is printed exactly once; a
// second run for the same grant is refused. Give it to the support agent over
// the operator's own secure channel, never in a ticket.

import "dotenv/config";
import { createServerSupabase } from "../lib/supabase";
import { runWithTenant } from "../lib/tenantContext";
import { issueSupportCredential } from "../modules/support-access/supportAccess.service";

async function main(): Promise<number> {
  const [tenantId, grantId] = process.argv.slice(2);
  if (!tenantId || !grantId) {
    console.error("usage: supportGrantCredential <tenant-id> <grant-id>");
    return 2;
  }
  const result = await runWithTenant({ tenantId }, () => issueSupportCredential(createServerSupabase(), grantId));
  if (!result.ok) {
    const reason = result.kind === "error" ? "the database call failed" : result.detail;
    console.error(`No credential issued: ${reason}`);
    return 1;
  }
  const { credential, expires_at } = result.data;
  console.log(credential);
  console.error(`Expires ${expires_at}. This is the only time it is shown.`);
  return 0;
}

main().then((code) => process.exit(code), (err) => {
  console.error(err);
  process.exit(1);
});
