# PI Server

The on-premises core: the Data Archive (time-series historian holding PI points,
also called tags) and the Asset Framework (AF, the asset model over it).

| Go to | For |
|---|---|
| `af-pse/` | AF concepts and PI System Explorer: elements, attributes, templates, data references, event frames, units of measure, annotations, AF security, import/export |
| `af-analytics/` | Analyses (expression, rollup, event frame generation, SQC), the expression function reference, scheduling, backfilling, and notifications |
| `da-admin/` | Running the Data Archive: PI point attributes, PI time syntax, exception and compression, archives, backups, security, tuning parameters, monitoring, troubleshooting, repair |
| `da-reference/` | Command-line utilities (`piconfig`, `piartool`, `pidiag`, ...), message log messages, database files, audit database, performance counters |
| `smt/` | System Management Tools, screen by screen: Point Builder, archives, mappings and trusts, message logs, totalizers, performance equations, digital states, licensing |
| `buf-ha/` | Buffering and high availability: buffer subsystem, Data Archive and AF collectives, client and interface failover |
| `install/` | Installing and upgrading Data Archive, AF server, Analysis Service and Notifications; authentication setup (Windows, OIDC, Identity Manager); certificates; command-line installs |
| `af-install/` | AF Client install, AF Collective Manager, client firewall settings |
| `topologies/` | Reference architectures and component placement |
| `builder/` | PI Builder, the Excel add-in for bulk editing of PI points and AF objects |

Easily confused:

- Data Archive security: concepts in `da-admin/`, authentication setup and
  required permissions in `install/`, screens in `smt/`. AF security: `af-pse/`.
- Calculations: AF analyses in `af-analytics/`; performance equation and
  totalizer points in `smt/`; display-time averages and totals are often just a
  PI Point data reference setting (`af-pse/`).
- Point attributes (`excdev`, `compdev`, `location1`, ...): `da-admin/`.
  Interface-specific meanings: the interface's manual in `data-ingress/`.
