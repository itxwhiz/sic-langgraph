import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import solc from "solc";
import {
  createPublicClient, createTestClient, createWalletClient, getAddress, http, parseEther
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { createSicClient } from "sic-escrow-mcp";

const require = createRequire(import.meta.url);

function compile() {
  const names = ["SicSupportedChain", "MockUSDC", "SICEscrow"];
  const sources = {};
  for (const name of names) {
    const file = name + ".sol";
    sources[file] = { content: readFileSync(new URL(file, import.meta.url), "utf8") };
  }
  const settings = {
    viaIR: true, optimizer: { enabled: true, runs: 200 }, evmVersion: "cancun",
    outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } }
  };
  const input = JSON.stringify({ language: "Solidity", sources, settings });
  const output = JSON.parse(solc.compile(input, {
    import(path) {
      if (!path.startsWith("@openzeppelin/contracts/") || path.includes("..")) {
        return { error: "Unexpected Solidity import" };
      }
      return { contents: readFileSync(require.resolve(path), "utf8") };
    }
  }));
  const errors = output.errors?.filter(error => error.severity === "error") ?? [];
  if (errors.length) throw Error(errors.map(error => error.formattedMessage).join("\n"));
  return {
    token: output.contracts["MockUSDC.sol"].MockUSDC,
    escrow: output.contracts["SICEscrow.sol"].SICEscrow
  };
}

function anvilBinary() {
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  const name = "@foundry-rs/anvil-" + process.platform + "-" + arch;
  const file = process.platform === "win32" ? "anvil.exe" : "anvil";
  try {
    return require.resolve(name + "/bin/" + file);
  } catch {
    throw Error("Install npm optional dependencies for this platform (" + name + ").");
  }
}

async function localPort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

async function startAnvil() {
  const port = await localPort();
  const rpcUrl = "http://127.0.0.1:" + port;
  const args = [
    "--host", "127.0.0.1", "--port", String(port), "--chain-id", "31337",
    "--no-cors", "--silent", "--accounts", "0"
  ];
  const child = spawn(anvilBinary(), args, {
    stdio: "ignore", windowsHide: true,
    env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}
  });
  const kill = () => { if (child.exitCode === null && !child.killed) child.kill(); };
  process.once("exit", kill);
  const done = new Promise(resolve => {
    child.once("close", resolve);
    child.once("error", resolve);
  });
  async function stop() {
    kill();
    await done;
    process.removeListener("exit", kill);
  }
  try {
    await once(child, "spawn");
    const options = { chain: foundry, transport: http(rpcUrl, { retryCount: 0, timeout: 1200 }), pollingInterval: 80 };
    const reader = createPublicClient(options);
    for (let i = 0; i < 100 && child.exitCode === null; i++) {
      const version = await reader.request({ method: "web3_clientVersion" }).catch(() => "");
      if (version.toLowerCase().includes("anvil")) {
        const chain = await reader.getChainId();
        if (chain !== 31337 || await reader.getBlockNumber() !== 0n) break;
        if (child.exitCode !== null) break;
        return { rpcUrl, reader, options, stop };
      }
      await delay(50);
    }
    throw Error("Could not start a fresh loopback Anvil on chain 31337.");
  } catch (error) {
    await stop();
    throw error;
  }
}

async function deploy(local, artifacts) {
  const { options, reader, rpcUrl } = local;
  const anvil = createTestClient({ ...options, mode: "anvil" });
  const deployer = privateKeyToAccount(generatePrivateKey());
  const treasury = privateKeyToAccount(generatePrivateKey()).address;
  const arbiter = privateKeyToAccount(generatePrivateKey()).address;
  const posterKey = generatePrivateKey();
  const workerKey = generatePrivateKey();
  const posterAddress = privateKeyToAccount(posterKey).address;
  const workerAddress = privateKeyToAccount(workerKey).address;
  for (const address of [deployer.address, posterAddress, workerAddress]) {
    await anvil.setBalance({ address, value: parseEther("10") });
  }
  const wallet = createWalletClient({ ...options, account: deployer });
  async function confirm(pending) {
    const receipt = await reader.waitForTransactionReceipt({ hash: await pending, timeout: 15000 });
    if (receipt.status !== "success") throw Error("Local setup transaction reverted.");
    return receipt;
  }
  async function install(contract, args) {
    const bytecode = "0x" + contract.evm.bytecode.object;
    const receipt = await confirm(wallet.deployContract({ abi: contract.abi, bytecode, args }));
    return getAddress(receipt.contractAddress);
  }

  // Mirror script/DeployLocal.s.sol with ephemeral roles and identical caps.
  const usdc = await install(artifacts.token, []);
  const escrow = await install(artifacts.escrow, [usdc, treasury, arbiter, 50, 259200n, false]);
  const units = 1_000_000n;
  for (const [functionName, amount] of [["setMaxTaskAmount", 100n], ["setMaxTotalEscrowed", 1000n]]) {
    await confirm(wallet.writeContract({
      address: escrow, abi: artifacts.escrow.abi, functionName, args: [amount * units]
    }));
  }
  await confirm(wallet.writeContract({
    address: usdc, abi: artifacts.token.abi, functionName: "mint", args: [posterAddress, 10000n * units]
  }));
  const connection = { rpcUrl, escrow, usdc };
  const poster = await createSicClient({ ...connection, privateKey: posterKey });
  const worker = await createSicClient({ ...connection, privateKey: workerKey });
  const config = await poster.readConfig();
  if (config.mainnetEnabled || config.chainId !== 31337 || config.feeBps !== 50 ||
      config.maxTaskAmount !== 100n * units || config.maxTotalEscrowed !== 1000n * units ||
      await poster.decimals() !== 6 || await poster.balanceOf(posterAddress) !== 10000n * units) {
    throw Error("Unexpected local deployment parameters.");
  }
  return { poster, worker, reader, anvil, treasury };
}

export async function withLocalEscrow(run) {
  const artifacts = compile();
  const local = await startAnvil();
  try {
    return await run(await deploy(local, artifacts));
  } finally {
    await local.stop();
  }
}
