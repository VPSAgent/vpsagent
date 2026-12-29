import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { HostGpuSupport } from "../src/api/types.ts";
import { formatGpuDevices, gpuControlState } from "../src/apps/gpu.ts";

const RTX_4060: HostGpuSupport = {
  available: true,
  provider: "nvidia",
  driverPresent: true,
  toolkitConfigured: true,
  devices: [{ name: "NVIDIA GeForce RTX 4060", memoryMb: 8192 }],
  reason: null,
};

const NO_GPU: HostGpuSupport = {
  available: false,
  provider: null,
  driverPresent: false,
  toolkitConfigured: false,
  devices: [],
  reason: "This server does not have a usable NVIDIA GPU or the NVIDIA Container Toolkit installed.",
};

const NEEDS_TOOLKIT: HostGpuSupport = {
  available: false,
  provider: "nvidia",
  driverPresent: true,
  toolkitConfigured: false,
  devices: [{ name: "NVIDIA GeForce RTX 4060", memoryMb: 8192 }],
  reason:
    "Found NVIDIA GeForce RTX 4060 on this server, but the NVIDIA Container Toolkit is not configured for Docker yet.",
};

describe("dashboard GPU control visibility and formatting", () => {
  it("formats single and multiple NVIDIA GPUs in plain English", () => {
    assert.equal(formatGpuDevices(RTX_4060), "NVIDIA GeForce RTX 4060 (8 GB)");
    assert.equal(
      formatGpuDevices({
        ...RTX_4060,
        devices: [
          { name: "NVIDIA L4", memoryMb: 24576 },
          { name: "NVIDIA L4", memoryMb: 24576 },
        ],
      }),
      "2× NVIDIA L4 (24 GB)",
    );
    assert.equal(
      formatGpuDevices({
        ...RTX_4060,
        devices: [
          { name: "NVIDIA L4", memoryMb: 24576 },
          { name: "NVIDIA GeForce RTX 4060", memoryMb: 8192 },
        ],
      }),
      "NVIDIA L4 (24 GB) + NVIDIA GeForce RTX 4060 (8 GB)",
    );
    assert.equal(
      formatGpuDevices({
        ...RTX_4060,
        devices: [
          { name: "NVIDIA L4", memoryMb: 24576 },
          { name: "NVIDIA GeForce RTX 4060", memoryMb: 8192 },
          { name: "NVIDIA L4", memoryMb: 24576 },
        ],
      }),
      "2× NVIDIA L4 (24 GB) + NVIDIA GeForce RTX 4060 (8 GB)",
    );
    assert.equal(formatGpuDevices({ ...RTX_4060, devices: [] }), "NVIDIA GPU");
    assert.equal(formatGpuDevices(null), "NVIDIA GPU");
  });

  it("hides GPU controls on servers with no GPU when the app setting is off", () => {
    assert.deepEqual(gpuControlState(NO_GPU, false), { kind: "hidden" });
    assert.deepEqual(gpuControlState(null, false), { kind: "hidden" });
    assert.deepEqual(gpuControlState(undefined, false), { kind: "hidden" });
  });

  it("shows a ready control when the server has a usable NVIDIA GPU and toolkit", () => {
    assert.deepEqual(gpuControlState(RTX_4060, false), {
      kind: "ready",
      label: "NVIDIA GeForce RTX 4060 (8 GB)",
    });
    assert.deepEqual(gpuControlState(RTX_4060, true), {
      kind: "ready",
      label: "NVIDIA GeForce RTX 4060 (8 GB)",
    });
  });

  it("lets the owner turn GPU off when the app has it enabled but the host GPU is unavailable", () => {
    assert.deepEqual(gpuControlState(NO_GPU, true), {
      kind: "enabled-unavailable",
      reason: NO_GPU.reason,
    });
    assert.equal(gpuControlState(null, true).kind, "enabled-unavailable");
  });

  it("shows a quiet setup hint when a card is present but the toolkit is not configured", () => {
    assert.deepEqual(gpuControlState(NEEDS_TOOLKIT, false), {
      kind: "needs-toolkit",
      reason: NEEDS_TOOLKIT.reason,
    });
  });
});
