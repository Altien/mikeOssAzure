# Project grouping labels

Open **Details** for a project and use **Grouping labels** to add or remove
practice areas, jurisdictions, and work types. A project can have several
values in each dimension. Anyone who can read the project can see its labels.
Project owners can change them when they update the project's details.
The existing **Legacy practice** value appears as read-only text in the label
editor.

The Projects list has a filter for each dimension. Each filter offers the
values used on projects you can access in the current workspace, including
projects beyond the current page. A project must match every selected
dimension. The practice area filter also matches the existing **Practice**
field, so older projects remain filterable. Matching ignores letter case.
**Select all matching** uses the same filters as the displayed rows.

## API and storage

`PATCH /api/projects/:projectId` accepts an optional `labels` array of
`{ dimension, value }` objects. Supplying the array replaces the project's
grouping labels in the same transaction as any details in the update. An
empty array clears them. Omitting `labels` leaves the project labels as they
are. The API trims values, keeps the first spelling of each case-insensitive
dimension/value pair, and accepts up to 100 labels with up to 120 characters per
value. Dimension keys use lowercase letters, digits, and underscores. The
initial interface offers `practice_area`, `jurisdiction`, and `work_type`.

The paginated `/api/projects` and `/api/projects/ids` routes accept the existing
`practice` filter plus `jurisdiction` and `work_type`. The filters run on the
server before pagination. `/api/projects/filter-options` returns visible
workspace values for these dimensions, and paginated project rows and project
details include `labels`.
The existing project overview, bulk ID and filter-options database functions
accept optional `p_label_filters`. The unpaginated overview used by older
pickers retains its two-argument call.

The database stores labels in `public.project_labels`. A tenant-scoped
foreign key ties each label to its project and deletes it with the project.
Forced row-level security isolates tenants. Project access controls which
projects contribute options and which members can manage labels.

Apply `0257_project_labels.sql` with the standard migration runner before
deploying the API. In merge order, the provider changes use `0252`–`0255`,
the prompt library uses `0256`, and the rubric judge and demo catalogue
follow grouping labels at `0258` and `0259`.

The `ProjectLabelFilter` control can also derive options from external rows
that supply `labels`. Its host owns selection and applies the filter to its
data source.

The opt-in database tests replay the migrations on a disposable PostgreSQL
server. Set `MIKE_TENANT_RLS_TEST_ADMIN_URL` to its superuser URL and run
`pnpm test src/__tests__/integration/projectLabels.postgres.test.ts` from
`backend/`.
