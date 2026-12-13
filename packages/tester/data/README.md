# Fixed data files for the stand-in provider

`aws-service-reference-index.json` is the document that the AWS API MCP server downloads from
`https://servicereference.us-east-1.amazonaws.com/` when it starts (a list of services, each with
the address of its own reference file). It is the published AWS Service Authorization Reference
index, saved unchanged on 20 November 2026 (462 services, 88 KB). The report runs serve this file
from the stand-in, so the server can start on a network with no way out. The per-service files
that it points to are answered by the stand-in with an empty list of read-only actions.
