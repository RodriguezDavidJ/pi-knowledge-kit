# Data ingress and export

How data gets into the PI System and out to other systems.

**Interfaces**: the classic collectors, writing PI points to a Data Archive.

| Go to | For |
|---|---|
| `interfaces/` | Overview and installation |
| `uniint/` | UniInt, the framework UniInt-based interfaces share: startup, configuration, failover, outputs |
| `int-opc-da/`, `dcom/` | OPC DA interface; DCOM settings it depends on |
| `int-rdbms/` | Relational databases over ODBC |
| `int-ufl/` | Files and streams (UFL) |
| `pi-to-pi/` | Copying points between Data Archives |

**Connectors**: newer collectors that also build AF structure.

| Go to | For |
|---|---|
| `connectors/` | Overview: what connectors are and when to use them |
| `con-admin/` | PI Data Collection Manager and relays, common to connectors |
| `con-opc-ua-g1/`, `con-opc-ua-g2/` | OPC UA, generation 1 and 2 (separate products; check which one is installed) |
| `con-mqtt/` | MQTT Sparkplug |
| `con-ufl/` | Files and streams (UFL) |
| `system-connector/` | Replicating AF objects and their points between PI Systems |

**Adapters and edge**: collection that sends OMF to PI Web API or CONNECT.

| Go to | For |
|---|---|
| `adp-opc-ua/`, `adp-mqtt/`, `adp-dnp3/`, `adp-rdbms/` | One adapter each |
| `eds/` | Edge Data Store: local storage and forwarding |
| `edgecmd/` | Command-line administration of adapters and Edge Data Store |
| `edge-mgmt/` | Managing many edge devices from CONNECT |

**Cloud transfer and export**

| Go to | For |
|---|---|
| `pi-to-connect/` | PI to CONNECT |
| `connect-to-pi/` | CONNECT to PI |
| `integrator-ba/` | PI Integrator for Business Analytics: shaped PI data for BI and analytics tools |

Easily confused:

- OPC UA and MQTT each have connector *and* adapter manuals; UFL and RDBMS have
  more than one product too. Identify the product before answering.
- Between PI Systems: `pi-to-pi/` moves points only; `system-connector/` moves
  AF objects and points.
- Interface question not answered in its own manual: try `uniint/`.
- Buffering for interfaces: `pi-server/buf-ha/`.
