# Lab setup

This guide covers two separate setups. Pick the one you need.

| | [Part A: Detroit lab](#part-a-detroit-machining-lab) | [Part B: other templates](#part-b-run-miravo-with-other-templates) |
| --- | --- | --- |
| **Use it for** | The Detroit machining line only | Any other factory: the built-in ones or your own `.miravo.yaml` file |
| **What runs** | Miravo, Litmus Edge, MQTT, PostgreSQL, order simulator and Grafana | Miravo only |
| **What it needs** | Docker and Litmus Edge | Bun |
| **Miravo page** | http://127.0.0.1:8080 | http://127.0.0.1:28080 |

Both can run at the same time. A template is a file that describes one factory.

## Before either part: get the project

```bash
git clone YOUR-FORK-ADDRESS miravo
cd miravo
git switch YOUR-BRANCH
```

Run every command in this guide from that `miravo` folder, in a Mac or Linux terminal.

---

## Part A: Detroit machining lab

> **This part is only for the Detroit lab.** It does not accept other templates. To run another factory, go to [Part B](#part-b-run-miravo-with-other-templates).

For a quick tour, see the [demo README](examples/miravo-litmus-edge-dfd/README.md). For deeper checks, see the [operations guide](examples/miravo-litmus-edge-dfd/operations.md).

### What you need

| Item | Detail |
| --- | --- |
| Docker | Running, with Linux containers and Docker Compose. Docker Desktop on a Mac works. |
| Memory for Docker | About 8 GB. Litmus Edge alone can use almost 4 GB. |
| Internet | Needed for the first start, which downloads and builds the other parts. |
| Git | To get this repository. |
| Free ports | 3000, 4222, 8080 and 8443. The optional browser tools also use 8081, 8082 and 35432. |
| Litmus Edge for Docker | Not part of this repository. See step A1. |

You do not need Bun for this lab.

### A1. Get Litmus Edge

Check which processor the computer has:

```bash
uname -m
```

`x86_64` means you need **AMD64**. `arm64` or `aarch64` means you need **ARM64**.

Then use one of these two ways.

**Load a downloaded file.** Download the Docker version from the [Litmus portal](https://portal.litmus.io/downloads), then load it:

```bash
docker load -i ~/Downloads/litmusedge-std-docker_4.4.3-amd64.docker.tar
```

The last line shows the exact name, such as `Loaded image: litmusedge-std-docker:4.4.3`.

**Or pull version 4.4.2 from the Litmus registry.** No login is needed. Use `-arm64` at the end for ARM64.

```bash
docker pull litmusedge.azurecr.io/litmusedge-std-docker:4.4.2-amd64
```

The demo was built for 4.4.2. Version 4.4.3 on AMD64 has also completed the automatic setup.

### A2. Choose that Litmus Edge

Put the exact name from step A1 in `LE_IMAGE`:

```bash
export LE_IMAGE=litmusedge-std-docker:4.4.3
```

The demo asks for version 4.4.2 unless you set this. It lasts until you close the terminal tab, so run it again in every new tab before you start the lab. You do not need it to stop the lab.

To set it permanently on a Mac, run this once:

```bash
echo 'export LE_IMAGE=litmusedge-std-docker:4.4.3' >> ~/.zshrc
```

### A3. Start the lab

`accept-eula` means you accept the Litmus Edge license terms.

```bash
docker compose -f demo.yml --profile accept-eula up --wait
```

The first start takes several minutes. To activate a Litmus Edge license online during setup, export `LITMUS_EDGE_LICENSE_KEY` first. Never save the key in this repository.

### A4. Check that it worked

```bash
docker compose -f demo.yml --profile accept-eula ps -a
```

- `edge-bind` and `le-setup` should say `Exited (0)`. They are one-time setup jobs, so this is correct.
- `miravo`, `litmus-edge`, `mqtt`, `postgresql`, `business` and `grafana` should say `Up ... (healthy)`.

### A5. Add the browser tools (optional)

MQTT and PostgreSQL have no web page of their own. This adds one for each.

First create the database user for the Database page. Do this once per computer, after the lab is running. If you ever delete the lab data with `-v`, do it again.

```bash
docker exec -i miravo-detroit-postgresql-1 psql -U detroit_owner -d acme -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE lab_editor LOGIN PASSWORD 'Miravo@Litmus1' IN ROLE pg_read_all_data, pg_write_all_data;
GRANT CONNECT ON DATABASE acme TO lab_editor;
SQL
```

Then start both pages:

```bash
docker compose -f demo-browser-tools.yml up -d
```

### Open each part

| Part | Address | Login |
| --- | --- | --- |
| Grafana dashboards | http://127.0.0.1:3000 | None |
| Miravo | http://127.0.0.1:8080 | `admin` / `Miravo@Litmus1` |
| Miravo factory floor | http://127.0.0.1:8080/floor/acme-detroit | Same as Miravo |
| Litmus Edge | https://127.0.0.1:8443 | `admin` / `Miravo@Litmus1` |
| Database (browser tool) | http://127.0.0.1:8081 | None. Can view and edit all data |
| MQTT (browser tool) | http://127.0.0.1:8082 | None. Choose **Detroit demo**, then **Connect** |

- **Litmus Edge needs `https`.** The browser warns about its certificate because Litmus Edge made its own. Continue past the warning.
- **The MQTT page can also send messages.** Leave its **Publish** section alone if you only want to look.
- **The Database page can change data.** Editing or deleting rows in the `business_` tables can stop the order simulator.
- **Passwords are public.** They are written in this repository, so use this lab only for demos.

### Connect pgAdmin or another database app

The browser tools (step A5) also open a port for database apps. In pgAdmin, choose **Register → Server** and enter:

| Field | Value |
| --- | --- |
| Name (General tab) | `Detroit lab` |
| Host name/address | `127.0.0.1` |
| Port | `35432` |
| Maintenance database | `acme` |
| Username | `lab_editor` |
| Password | `Miravo@Litmus1` |

Keep `acme` as the maintenance database. This user cannot open the default one, `postgres`. The tables are under **Databases → acme → Schemas → public → Tables**.

### What each part does

| Container | Job | How to look inside |
| --- | --- | --- |
| `miravo` | Simulates the 11 machines | Miravo page |
| `litmus-edge` | Collects and processes machine readings | Litmus Edge page |
| `mqtt` | Passes MQTT messages from Miravo to Litmus Edge | MQTT page |
| `postgresql` | Stores history, downtime, orders and stock | Database page |
| `business` | Creates orders, reserves material and tracks parts | `ops_orders` and `ops_inventory` on the Database page |
| `grafana` | Shows the dashboards | Grafana page |
| `edge-bind` | Prepares Litmus Edge storage, then stops | Its status in step A4 |
| `le-setup` | Configures Litmus Edge, then stops | Its log, see [Fix common problems](#fix-common-problems) |

The same data is available in the terminal:

```bash
docker exec -it miravo-detroit-mqtt-1 mosquitto_sub -t "AcmePrecision/#" -v
docker exec -it miravo-detroit-postgresql-1 psql -U acme_reader -d acme -c "select * from ops_orders"
```

### Open the lab from another computer

The pages only open on the computer that runs the lab. Keep it that way, because some have no login. To view them from a second computer, run this on the second computer and leave it open:

```bash
ssh -L 3000:127.0.0.1:3000 -L 8080:127.0.0.1:8080 -L 8443:127.0.0.1:8443 \
    -L 8081:127.0.0.1:8081 -L 8082:127.0.0.1:8082 USER@LAB-COMPUTER
```

Then use the same addresses as above. Those five ports must be free on the second computer.

### Stop and start again

**Stop everything.** The browser tools go first, then the lab:

```bash
docker compose -f demo-browser-tools.yml down
docker compose -f demo.yml --profile accept-eula down
```

To check, run `docker ps`. Nothing in the list should start with `miravo-`. Your data stays in Docker on that computer.

**Start everything again.** Use your own Litmus Edge name from step A1 in the first line:

```bash
export LE_IMAGE=litmusedge-std-docker:4.4.3
docker compose -f demo.yml --profile accept-eula up --wait
docker compose -f demo-browser-tools.yml up -d
```

Then open the [same pages](#open-each-part) as before.

**Do not add `-v` to the lab's stop command.** It deletes all lab data, including the Litmus Edge setup. Use it only to start over from nothing.

Git does not carry lab data. A new computer always starts with an empty lab.

### Fix common problems

| What you see | What to do |
| --- | --- |
| `No such image` for `litmusedge-std-docker:4.4.2` | `LE_IMAGE` is not set in this tab. Repeat step A2. |
| `port is already allocated` | Another program uses that port. Stop it, or choose another port, for example `export GRAFANA_PORT=3001`. The others are `MIRAVO_PORT`, `LE_UI_PORT` and `LE_BROKER_PORT`. |
| Litmus Edge page shows error 400 | The address starts with `http`. Use `https`. |
| `le-setup` shows a number other than 0 | Run `docker compose -f demo.yml --profile accept-eula logs --tail=30 le-setup`. |
| Browser tools say a network is not found | Start the lab first (step A3). |
| Stopping the lab reports a network still in use | Stop the browser tools, then stop the lab again. |
| Database page does not open | Create the `lab_editor` user (step A5), then run the browser tools start command again. |
| Dashboards are empty | Wait a few minutes. The line starts empty and the first part takes time to finish. |
| Launching another template is refused | This lab only accepts the Detroit line. Use [Part B](#part-b-run-miravo-with-other-templates) for other templates. |

---

## Part B: Run Miravo with other templates

> **This part is for loading other templates, not for the Detroit lab.** It runs Miravo by itself, without Litmus Edge, PostgreSQL, orders or Grafana.

### B1. Install Bun

Bun is the program that runs Miravo. Install it once per computer:

```bash
curl -fsSL https://bun.sh/install | bash
```

Open a new terminal tab and go back to the `miravo` folder. To check that it worked, run `bun --version`. It should print a version number.

### B2. Prepare the project

Do this once after getting the project, and again after pulling new changes:

```bash
bun install
bun run --cwd packages/console build
```

The second command builds the web page. Without it, Miravo runs but its page does not open.

### B3. Start Miravo

This starts the built-in `smart-factory` template:

```bash
bun run packages/cli/src/index.ts start -t smart-factory --name playground \
  --no-input --no-auth --mqtt-mode embedded \
  --mqtt-host 127.0.0.1 --opcua-host 127.0.0.1 --modbus-host 127.0.0.1 --s7-host 127.0.0.1 \
  --admin-port 28080 --mqtt-port 21883 --opcua-port 24840 --modbus-port 21502 --s7-port 21102
```

Wait for **Factory started**, then open http://127.0.0.1:28080. There is no login. These ports do not clash with Part A.

To start with your own file instead, replace `smart-factory` after `-t` with its path, such as `~/my-factory.miravo.yaml`.

**To stop,** press **Ctrl+C** in that tab. **To start again,** run the same command. It continues where it left off because the `--name` is the same. Add `--fresh` to start over.

### B4. Load another template

Miravo can run several templates at once. Keep it running and use any of these ways.

**A built-in template, from the web page.** Open **Templates**, then choose **Launch** on a card.

**Your own file, from a second terminal tab.** Check the file first, then load it and confirm when asked:

```bash
bun run packages/cli/src/index.ts validate /path/to/my-factory.miravo.yaml
bun run packages/cli/src/index.ts load -t /path/to/my-factory.miravo.yaml --admin-url http://127.0.0.1:28080
```

**Your own file, from the web page.** Put it in its own folder and it appears under **Templates**:

```text
~/.miravo/templates/my-factory/my-factory.miravo.yaml
```

The file name must end in `.miravo.yaml`. If your template uses its own `.asset.yaml` files, keep them together as described in [custom content](packages/web/src/content/docs/en/core/custom-content.mdx).

### B5. Switch or remove templates

- **Look at another factory:** on **Factory**, choose **Open floor** on its card. Your own templates may not have a floor drawing.
- **Remove a factory:** on **Factory**, choose **Unload** on its card. Launching it again starts it fresh.

### B6. Connect to the data

| Protocol | Address |
| --- | --- |
| MQTT | `127.0.0.1:21883` |
| OPC UA | `opc.tcp://127.0.0.1:24840` |
| Modbus TCP | `127.0.0.1:21502` |
| Siemens S7 | `127.0.0.1:21102` |

All loaded templates share these addresses. See the [command reference](packages/web/src/content/docs/en/cli/reference.mdx) for every option.
