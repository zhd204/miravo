# Set up the Detroit lab on a new computer

Follow these steps to start the whole lab, open every part of it in a browser and stop it again. For a quick tour, see the [README](README.md). For deeper checks, see the [operations guide](operations.md).

## What you need

| Item | Detail |
| --- | --- |
| Docker | Running, with Linux containers and Docker Compose. Docker Desktop on a Mac works. |
| Memory for Docker | About 8 GB. Litmus Edge alone can use almost 4 GB. |
| Internet | Needed for the first start, which downloads and builds the other parts. |
| Git | To get this repository. |
| Free ports | 3000, 4222, 8080 and 8443. The optional browser tools also use 8081, 8082 and 35432. |
| Litmus Edge for Docker | Not part of this repository. See step 2. |

You do not need Bun to run the lab. Run every command below from the root folder of the repository, in a Mac or Linux terminal.

## 1. Get the project

```bash
git clone YOUR-FORK-ADDRESS miravo
cd miravo
git switch YOUR-BRANCH
```

## 2. Get Litmus Edge

Check which processor the computer has:

```bash
uname -m
```

`x86_64` means you need **AMD64**. `arm64` or `aarch64` means you need **ARM64**.

Then use one of these two ways.

**A. Load a downloaded file.** Download the Docker version from the [Litmus portal](https://portal.litmus.io/downloads), then load it:

```bash
docker load -i ~/Downloads/litmusedge-std-docker_4.4.3-amd64.docker.tar
```

The last line shows the exact name, such as `Loaded image: litmusedge-std-docker:4.4.3`.

**B. Pull version 4.4.2 from the Litmus registry.** No login is needed. Use `-arm64` at the end for ARM64.

```bash
docker pull litmusedge.azurecr.io/litmusedge-std-docker:4.4.2-amd64
```

The demo was built for 4.4.2. Version 4.4.3 on AMD64 has also completed the automatic setup.

## 3. Choose that Litmus Edge

Put the exact name from step 2 in `LE_IMAGE`:

```bash
export LE_IMAGE=litmusedge-std-docker:4.4.3
```

This lasts until you close the terminal tab. Run it again in every new tab, including before you stop the lab.

## 4. Start the lab

`accept-eula` means you accept the Litmus Edge license terms.

```bash
docker compose -f demo.yml --profile accept-eula up --wait
```

The first start takes several minutes. To activate a Litmus Edge license online during setup, export `LITMUS_EDGE_LICENSE_KEY` first. Never save the key in this repository.

## 5. Check that it worked

```bash
docker compose -f demo.yml --profile accept-eula ps -a
```

- `edge-bind` and `le-setup` should say `Exited (0)`. They are one-time setup jobs, so this is correct.
- `miravo`, `litmus-edge`, `mqtt`, `postgresql`, `business` and `grafana` should say `Up ... (healthy)`.

## 6. Add the browser tools (optional)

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

## Open each part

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

## Connect pgAdmin or another database app

The browser tools (step 6) also open a port for database apps. In pgAdmin, choose **Register → Server** and enter:

| Field | Value |
| --- | --- |
| Name (General tab) | `Detroit lab` |
| Host name/address | `127.0.0.1` |
| Port | `35432` |
| Maintenance database | `acme` |
| Username | `lab_editor` |
| Password | `Miravo@Litmus1` |

Keep `acme` as the maintenance database. This user cannot open the default one, `postgres`. The tables are under **Databases → acme → Schemas → public → Tables**.

## What each part does

| Container | Job | How to look inside |
| --- | --- | --- |
| `miravo` | Simulates the 11 machines | Miravo page |
| `litmus-edge` | Collects and processes machine readings | Litmus Edge page |
| `mqtt` | Passes MQTT messages from Miravo to Litmus Edge | MQTT page |
| `postgresql` | Stores history, downtime, orders and stock | Database page |
| `business` | Creates orders, reserves material and tracks parts | `ops_orders` and `ops_inventory` on the Database page |
| `grafana` | Shows the dashboards | Grafana page |
| `edge-bind` | Prepares Litmus Edge storage, then stops | Its status in step 5 |
| `le-setup` | Configures Litmus Edge, then stops | Its log, see [Fix common problems](#fix-common-problems) |

The same data is available in the terminal:

```bash
docker exec -it miravo-detroit-mqtt-1 mosquitto_sub -t "AcmePrecision/#" -v
docker exec -it miravo-detroit-postgresql-1 psql -U acme_reader -d acme -c "select * from ops_orders"
```

## Open the lab from another computer

The pages only open on the computer that runs the lab. Keep it that way, because some have no login. To view them from a second computer, run this on the second computer and leave it open:

```bash
ssh -L 3000:127.0.0.1:3000 -L 8080:127.0.0.1:8080 -L 8443:127.0.0.1:8443 \
    -L 8081:127.0.0.1:8081 -L 8082:127.0.0.1:8082 USER@LAB-COMPUTER
```

Then use the same addresses as above. Those five ports must be free on the second computer.

## Stop and start again

Stop the browser tools first, then the lab:

```bash
docker compose -f demo-browser-tools.yml down
docker compose -f demo.yml --profile accept-eula down
```

Your data stays in Docker on that computer. To start again, repeat steps 3 and 4, then step 6 if you want the browser tools.

Adding `-v` to the second command **deletes all lab data**, including the Litmus Edge setup. Use it only to start over from nothing.

Git does not carry lab data. A new computer always starts with an empty lab.

## Fix common problems

| What you see | What to do |
| --- | --- |
| `No such image` for `litmusedge-std-docker:4.4.2` | `LE_IMAGE` is not set in this tab. Repeat step 3. |
| `port is already allocated` | Another program uses that port. Stop it, or choose another port, for example `export GRAFANA_PORT=3001`. The others are `MIRAVO_PORT`, `LE_UI_PORT` and `LE_BROKER_PORT`. |
| Litmus Edge page shows error 400 | The address starts with `http`. Use `https`. |
| `le-setup` shows a number other than 0 | Run `docker compose -f demo.yml --profile accept-eula logs --tail=30 le-setup`. |
| Browser tools say a network is not found | Start the lab first (step 4). |
| Stopping the lab reports a network still in use | Stop the browser tools, then stop the lab again. |
| Database page does not open | Create the `lab_editor` user (step 6), then run the browser tools start command again. |
| Dashboards are empty | Wait a few minutes. The line starts empty and the first part takes time to finish. |
| Launching another template is refused | This lab only accepts the Detroit line. Run a separate Miravo for other templates. |
