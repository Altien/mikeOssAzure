# Demo catalogue

The **Examples** tab on **Projects** lists demo tasks from the catalogue
island. Search the task titles, instructions and keywords, or filter by
practice area, jurisdiction and work type. A task you have started shows
**Started** and links to your demo project.

Select a demo task to preview its source documents, project prompt, rubric,
licence and attribution. Choose **Start** to create a private demo project
in the current organisation. The preview shows document progress while a background
worker creates the project. Mike supports up to 5,000 documents and 1 GiB of source
files per task version. The worker creates document and version metadata for each
source file and links it to the task version that the member selected.

Mike reads the original files and their verified `mike-extracted-text-v1` text from
the island as needed. The island retains the shared source files and text. The chat
opens with the project prompt in its input. The rubric and grouping labels are
available in the project. Use **Start** again to create another demo project.

Nested data room folders are preserved as project subfolders.
Examples with at least 1,000 documents show **Large data room**, the document
count and total file size in the list and in the preview before you start.

If a worker crashes immediately after creating the project, a partially
prepared private project can remain in **Projects**. You can delete that
project and start the demo again from **Examples**.

Demo tasks appear in **Examples**. Linked documents follow the demo project's
permissions. Project search combines the current linked versions with tenant-owned
uploads and edits. An edit creates a tenant-owned version, while version history
continues to resolve the original from the island. A document download or export
retrieves the linked file when requested. A copy to another project or a workflow
creates a tenant-owned file for that selection.

The island is a live dependency for linked source documents. Mike reports an
unavailable source read and marks catalogue search coverage incomplete if the
island cannot answer. Existing demos with copied source files keep their local
files and text.

## Enable Examples

In a single-tenant installation, an installation administrator can save the
catalogue island’s HTTPS URL and installation read key in **Settings >
Connectors > Harvey Labs examples**. The saved key is encrypted and handled
by the backend.

For a managed installation, configure both `demo-catalogue-url` and
`demo-catalogue-read-key` in Key Vault. The environment equivalents are
`DEMO_CATALOGUE_URL` and `DEMO_CATALOGUE_READ_KEY`. Configure both values at the
same source. The island read key grants access to its assigned catalogue
sources.

An organisation administrator enables **Harvey Labs examples** in **Settings
> Connectors** for that organisation. Members then see **Examples** when
working in the organisation. If the island is temporarily unavailable, the
Examples tab shows an error and the organisation’s Projects list stays
available.

Apply migrations `0259` through `0262` after the prompt library, grouping labels
and rubric judge migrations. Linked search uses the island's document-text search
endpoint. The catalogue island is maintained outside Mike.
