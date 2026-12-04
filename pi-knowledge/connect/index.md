# AVEVA CONNECT

AVEVA's cloud platform. It is separate from the on-premises PI System; the two
meet through the agents and adapters in `data-ingress/`.

| Go to | For |
|---|---|
| `connect/` | The platform: sign-in, accounts and users, folders, integrations and access tokens, Flex credits and licensing, AVEVA Cloud Storage |
| `data-services/` | CONNECT data services: streams and types (Sequential Data Store), events, asset and metadata rules, data collection (OMF connections), data views and virtual tables, trends, and its own security (users, groups, roles, clients) |

Sending PI or edge data up to CONNECT: `data-ingress/`. The data services REST
API reference is not captured; the linked `aveva:` pages are on docs.aveva.com.
