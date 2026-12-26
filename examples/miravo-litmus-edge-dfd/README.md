# Miravo × Litmus Edge | AcmePrecision Detroit

A 400-piece order is running. The compressor starts losing pressure. **Which station stops first, and how do you know when production has recovered?**

Run a simulated Detroit machining line in Docker. Miravo moves wheel hubs through six stations. Litmus Edge reads 11 assets over OPC UA, Modbus TCP, Siemens S7 and MQTT. Follow a single part in Grafana or [trigger the air leak yourself](#run-the-air-leak-drill).

## Start the bundled Edge

Start Docker and load [Litmus Edge](https://portal.litmus.io/downloads). [Need help loading it?](operations.md#local-setup)

If you accept the Litmus Edge terms, run this from the root of the [Miravo repository](https://github.com/litmusautomation/miravo).

```sh
docker compose -f demo.yml --profile accept-eula up --wait
```

The first start takes a few minutes. When the command finishes, open [Grafana](http://127.0.0.1:3000/?kiosk). No login needed.

## Watch the first part

1. In **Plant Overview**, find **OP10 · Rough**. Follow the line to **RB02 · Pack**.
2. Look for **Starved**. On a new line, the station is waiting for its first part.
3. Watch **Good packs** rise from zero. Click **CV01 · Inspect** to see the inspection readings. If a menu opens, choose **Edge operations**.

![Plant Overview showing the six stations and packed parts in an example run](img/plant-overview.png)

## Explore Miravo and Litmus Edge

Sign in to both apps as **`admin`** with **`Miravo@Litmus1`**. All local demo services share this password. Keep the demo on your computer.

- In [Miravo](http://127.0.0.1:8080/), open **Integrations → Litmus Edge**. Look for **Litmus Edge Demo**.
- In [Litmus Edge](https://127.0.0.1:8443/), open **DeviceHub**. Find the compressor and compare `header_pressure` with **Header pressure** in Grafana.

## Run the air leak drill

Keep Grafana open beside [Miravo](http://127.0.0.1:8080/floor/acme-detroit#presenter). Wait for a good pack and air pressure above 6.5 bar.

1. Choose **Guided → Shop air leak**. Start the session and select **Trigger leak**.
2. Watch the pressure fall. In Grafana, open **Incidents** and find the first affected station.
3. When **Review repair** appears, check the reading and approve the simulated repair within 60 seconds. Watch for pressure to recover and a new part to pass the affected stations.

For a second challenge, try the [MQTT outage](operations.md#present-the-line-in-five-minutes). Can you tell a missing reading from a stopped machine?

## Stop and resume

Run this command from the repository root.

```bash
docker compose -f demo.yml --profile accept-eula down
```

Your data stays in Docker. Run the startup command again to resume.

[Set up on a new computer](../../lab-setup.md#part-a-detroit-machining-lab) · [Startup help](operations.md#local-setup) · [Use an existing Edge appliance](operations.md#connect-an-assigned-development-appliance) · [Operations guide](operations.md)
