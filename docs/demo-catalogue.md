# Demo catalogue

The **Examples** tab on **Projects** lists demo tasks from the catalogue
island. Search the task titles, instructions and keywords, or filter by
practice area, jurisdiction and work type. A task you have started shows
**Started** and links to your demo project.

Select a demo task to preview its source documents, project prompt, rubric,
licence and attribution. Choose **Start** to create a private demo project
in the current organisation. The preview shows the document count as a background worker prepares the project.
Mike supports up to 5,000 documents and 1 GiB of source files per task version. The worker copies the selected task version’s source
documents into tenant storage using short-lived read links. Azure copies the files
within Blob Storage, and filesystem installs stream them into local storage.
Mike reuses verified `mike-extracted-text-v1` text and queues normal extraction
when that format is unavailable. Source files, prompt, rubric and grouping labels
are available when the chat opens with the project prompt in its input. Use
**Start** again to create another demo project.

Nested data room folders are preserved as project subfolders.
Examples with at least 1,000 documents show **Large data room**, the document
count and total file size in the list and in the preview before you start.

If a worker crashes immediately after creating the project, a partially
prepared private project can remain in **Projects**. You can delete that
project and start the demo again from **Examples**.

Demo tasks appear in **Examples**. The resulting demo projects are private
projects and continue to work if the catalogue island is unavailable.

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

Apply `0259_demo_catalogue.sql` after the prompt library, grouping labels and
rubric judge migrations. The catalogue island is maintained outside Mike.
