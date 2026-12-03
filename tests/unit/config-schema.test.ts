import assert from "node:assert/strict";
import { homedir, tmpdir } from "node:os";
import { test } from "node:test";
import { checkWorkspaceRoot, configTemplate, validateConfigObject } from "../../src/contracts/config.ts";
import {
  CODEBUDDY_PINNED_CLI_VERSION,
  CONFIG_SCHEMA_VERSION,
  OPENCODE_ADAPTER_ID,
  OPENCODE_PINNED_VERSION,
  QODER_PINNED_CLI_VERSION,
  opencodeProtocol,
} from "../../src/contracts/version.ts";

function withConfig(mutate: (config: Record<string, unknown>) => void): unknown {
  const config = JSON.parse(JSON.stringify(configTemplate())) as Record<string, unknown>;
  mutate(config);
  return config;
}

/** v3 里的 OpenCode 项（大多数既有断言的落点）。 */
function opencodeOf(config: Record<string, unknown>): Record<string, unknown> {
  const backends = config["backends"] as Record<string, Record<string, unknown>>;
  return backends["opencode"]!;
}

function withCodebuddy(mutate: (entry: Record<string, unknown>) => void = () => {}): unknown {
  return withConfig((config) => {
    const backends = config["backends"] as Record<string, unknown>;
    backends["codebuddy"] = {
      adapter: "codebuddy-sdk",
      enabled: false,
      pinnedVersion: CODEBUDDY_PINNED_CLI_VERSION,
      executable: "/opt/homebrew/bin/codebuddy",
      auth: { mode: "cli-login" },
      models: { default: "glm-5.3", allowed: ["glm-5.3"] },
    };
    mutate(backends["codebuddy"] as Record<string, unknown>);
  });
}

test("CodeBuddy 自动审批范围须来自隔离工作区的相对路径和本后端登记的命令", () => {
  const config = withCodebuddy((entry) => { entry["enabled"] = true; }) as Record<string, unknown>;
  config["isolation"] = { mode: "auto" };
  const workspace = {
    id: "codebuddy-auto", root: `${homedir()}/auto-preview`, profiles: ["review", "edit"],
    codebuddyWritePreview: true,
    codebuddyAutoApproval: { paths: ["docs/**"], commandIds: ["smoke"] },
    commandPreview: [{ id: "smoke", backend: "codebuddy", executable: process.execPath, args: ["--version"], timeoutMs: 5_000 }],
  };
  config["workspaces"] = [workspace];
  assert.equal(validateConfigObject(config).ok, true);
  assert.equal(validateConfigObject({ ...config, isolation: { mode: "off" } }).ok, false);
  for (const paths of [["/tmp/*"], ["docs/../*"], ["docs\\*"]]) {
    const invalid = { ...workspace, codebuddyAutoApproval: { paths, commandIds: ["smoke"] } };
    assert.equal(validateConfigObject({ ...config, workspaces: [invalid] }).ok, false);
  }
  const otherBackend = { ...workspace, commandPreview: [{ ...workspace.commandPreview[0], backend: "opencode" }] };
  assert.equal(validateConfigObject({ ...config, workspaces: [otherBackend] }).ok, false);
});

test("OpenCode 工作区规则与临时工具使用自己的登记及隔离", () => {
  const config = configTemplate();
  const workspace = {
    id: "open-auto", root: `${homedir()}/open-preview`, profiles: ["review", "edit"],
    nativeWritePreview: true,
    opencodeAutoApproval: { paths: ["docs/**"], commandIds: ["smoke"] },
    opencodeCommandTools: [{ id: "node", executable: process.execPath }],
    commandPreview: [{ id: "smoke", executable: process.execPath, args: ["--version"], timeoutMs: 5_000 }],
  };
  const enabled = { ...config, isolation: { mode: "auto" }, workspaces: [workspace] };
  assert.equal(validateConfigObject(enabled).ok, true);
  assert.equal(validateConfigObject({ ...enabled, isolation: { mode: "off" } }).ok, false);
  const invalid = { ...workspace, commandPreview: [{ ...workspace.commandPreview[0], backend: "codebuddy" }] };
  assert.equal(validateConfigObject({ ...enabled, workspaces: [invalid] }).ok, false);
});

test("示例配置是 schemaVersion=3 的单 OpenCode 后端配置，默认 limits 被填充", () => {
  const result = validateConfigObject(configTemplate());
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.sourceSchemaVersion, 3);
    assert.equal(result.config.schemaVersion, 3);
    assert.equal(result.config.defaultBackend, "opencode");
    const opencode = result.config.backends["opencode"];
    assert.ok(opencode && opencode.adapter === "opencode-http");
    assert.equal(opencode.pinnedVersion, "1.18.32");
    assert.deepEqual(opencode.modelProfiles["default"], {
      providerID: "minimax",
      modelID: "MiniMax-M3.1-Flash",
    });
    assert.equal(result.config.limits.activeRuns, 1);
    assert.equal(result.config.limits.waitTimeoutMs, 20_000);
    assert.equal(result.config.transport.stdio, true);
    assert.equal(result.config.transport.http.enabled, false);
  }
});

test("v2 配置在内存中规范化为仅含 opencode 的 v3 表达，不改写磁盘结构", () => {
  const v2 = {
    schemaVersion: 2,
    mode: "personal",
    backend: {
      adapter: "opencode-http",
      pinnedVersion: "1.18.32",
      modelProfiles: {
        default: { providerID: "minimax", modelID: "MiniMax-M3.1-Flash" },
      },
    },
    workspaces: [],
    limits: {},
    transport: {},
  };
  const result = validateConfigObject(v2);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.sourceSchemaVersion, 2);
    assert.equal(result.config.schemaVersion, 3);
    assert.equal(result.config.defaultBackend, "opencode");
    const opencode = result.config.backends["opencode"];
    assert.ok(opencode && opencode.adapter === "opencode-http");
    assert.equal(opencode.modelProfiles["default"]!.modelID, "MiniMax-M3.1-Flash");
    assert.ok(!("codebuddy" in result.config.backends));
  }
  assert.equal(validateConfigObject({ ...v2, backend: { ...v2.backend, pinnedVersion: "2.4.3" } }).ok, false);
});

test("OpenCode 写入预览要求在 v3 工作区显式登记 edit 并启用隔离", () => {
  const workspace = { id: "preview", root: `${homedir()}/preview-project`, profiles: ["review", "edit"], nativeWritePreview: true };
  const configured = (entry: typeof workspace, mode: "off" | "auto", enabled = true) => withConfig((config) => {
    config["workspaces"] = [entry];
    config["isolation"] = { mode };
    opencodeOf(config)["enabled"] = enabled;
  });
  assert.equal(validateConfigObject(configured(workspace, "auto")).ok, true);
  for (const config of [configured(workspace, "off"), configured({ ...workspace, profiles: ["review"] }, "auto"), configured(workspace, "auto", false)]) {
    const result = validateConfigObject(config);
    assert.ok(!result.ok && result.issues.some((issue) => issue.includes("nativeWritePreview")));
  }
  assert.equal(validateConfigObject(configured({ ...workspace, nativeWritePreview: false }, "off")).ok, true);
});

test("OpenCode 原生删除可独立开启并要求 edit 和隔离", () => {
  const configured = (modelID: string, isolation = "auto", profiles = ["review", "edit"]) => withConfig((config) => {
    config["workspaces"] = [{ id: "preview", root: `${homedir()}/preview-project`, profiles, opencodeNativeDeletePreview: true }];
    config["isolation"] = { mode: isolation };
    opencodeOf(config)["modelProfiles"] = { default: { providerID: "fixture", modelID } };
  });
  for (const modelID of ["gpt-5-test", "deepseek-flash", "gpt-4.1", "gpt-oss-20b"]) {
    assert.equal(validateConfigObject(configured(modelID)).ok, true);
  }
  for (const config of [configured("gpt-5-test", "off"), configured("gpt-5-test", "auto", ["review"])]) {
    const invalid = validateConfigObject(config);
    assert.ok(!invalid.ok && invalid.issues.some((issue) => issue.includes("opencodeNativeDeletePreview")));
  }
});

test("工作区通过本地配置显式登记 OpenCode 受控命令", () => {
  const command = { id: "smoke-test", executable: "/usr/bin/true", args: ["--", "literal argument"], timeoutMs: 20_000 };
  const workspace = { id: "preview", root: `${homedir()}/preview-project`, profiles: ["review"] };
  const configured = (commands: unknown, mode: "off" | "auto", enabled = true) => withConfig((config) => {
    config["workspaces"] = [{ ...workspace, commandPreview: commands }];
    config["isolation"] = { mode };
    opencodeOf(config)["enabled"] = enabled;
  });
  const valid = validateConfigObject(configured([command], "auto"));
  assert.ok(valid.ok);
  assert.deepEqual(valid.config.workspaces[0]?.commandPreview, [command]);
  assert.ok(validateConfigObject(configured([], "off")).ok);

  for (const config of [configured([command], "off"), configured([command], "auto", false), configured([command, command], "auto")]) {
    const invalid = validateConfigObject(config);
    assert.ok(!invalid.ok && invalid.issues.some((issue) => issue.includes("commandPreview")));
  }
  for (const changes of [
    { id: "debug\n" }, { executable: "relative" }, { executable: "/" }, { executable: "/usr/bin/../bin/true" },
    { args: ["nul\0arg"] }, { args: Array(33).fill("x") }, { args: ["x".repeat(1025)] },
    { timeoutMs: 20_001 }, { timeoutMs: 0 }, { timeoutMs: 0.5 },
    { cwd: "/tmp/elsewhere" }, { env: { HOME: "/tmp/elsewhere" } },
  ]) {
    const invalid = validateConfigObject(configured([{ ...command, ...changes }], "auto"));
    assert.ok(!invalid.ok && invalid.issues.some((issue) => issue.includes("commandPreview")), JSON.stringify(changes));
  }
});

test("Qoder 原生文件变更要求隔离、本机登录和单次 operator 审批", () => {
  const configured = (options: {
    mode?: string; approval?: string; auth?: Record<string, string>; profiles?: string[]; write?: boolean; remove?: boolean; live?: boolean;
  } = {}) =>
    withConfig((config) => {
      const backends = config["backends"] as Record<string, unknown>;
      backends["qoder"] = {
        adapter: "qoder-sdk", enabled: true, pinnedVersion: QODER_PINNED_CLI_VERSION, executable: "/opt/homebrew/bin/qodercli",
        auth: options.auth ?? { mode: "cli-login" }, models: { default: "qfmodel", allowed: ["qfmodel"] },
        approvals: { mode: options.approval ?? "operator" },
      };
      config["isolation"] = { mode: options.mode ?? "auto" };
      config["workspaces"] = [{ id: "preview", root: `${homedir()}/preview-project`,
        profiles: options.profiles ?? ["review", "edit"], qoderWritePreview: options.write ?? true,
        qoderNativeDeletePreview: options.remove ?? false,
        ...(options.live === undefined ? {} : { qoderLiveSessionPreview: options.live }) }];
    });
  assert.equal(validateConfigObject(configured()).ok, true);
  assert.equal(validateConfigObject(configured({ live: true })).ok, true);
  assert.equal(validateConfigObject(configured({ live: true, write: false, remove: true })).ok, true);
  const deleteWithoutIsolation = validateConfigObject(configured({ mode: "off", write: false, remove: true }));
  assert.ok(!deleteWithoutIsolation.ok && deleteWithoutIsolation.issues.some((issue) => issue.includes("qoderNativeDeletePreview")));
  const withoutWrite = validateConfigObject(configured({ live: true, write: false }));
  assert.ok(!withoutWrite.ok && withoutWrite.issues.some((issue) => issue.includes("qoderLiveSessionPreview")));
  for (const config of [
    configured({ mode: "off" }),
    configured({ approval: "platform_auto" }),
    configured({ auth: { mode: "credential-file", file: "/absolute/qoder-auth.json" } }),
    configured({ profiles: ["review"] }),
  ]) {
    const invalid = validateConfigObject(config);
    assert.ok(!invalid.ok && invalid.issues.some((issue) => issue.includes("qoderWritePreview")));
  }
});

test("命令登记可以显式绑定启用的 CodeBuddy", () => {
  const command = { id: "smoke-test", backend: "codebuddy", executable: "/usr/bin/true", args: [], timeoutMs: 1_000 };
  const configured = (enabled: boolean, backend = command.backend) => {
    const template = withCodebuddy((entry) => { entry["enabled"] = enabled; }) as Record<string, unknown>;
    return {
      ...template, isolation: { mode: "auto" },
      workspaces: [{ id: "preview", root: `${homedir()}/preview-project`, profiles: ["review"],
        commandPreview: [{ ...command, backend }] }],
    };
  };
  const valid = validateConfigObject(configured(true));
  assert.ok(valid.ok);
  assert.deepEqual(valid.config.workspaces[0]?.commandPreview, [command]);
  for (const template of [configured(false), configured(true, "qoder")]) {
    const invalid = validateConfigObject(template);
    assert.ok(!invalid.ok && invalid.issues.some((issue) => issue.includes("commandPreview")));
  }
});

test("CodeBuddy 原生文件变更要求显式 edit、隔离和本机登录", () => {
  const configured = (profile: "edit" | "review", auth: Record<string, unknown>, remove = false) => ({
    ...(withCodebuddy((entry) => { entry["enabled"] = true; entry["auth"] = auth; entry["approvals"] = { mode: "operator" }; }) as Record<string, unknown>),
    isolation: { mode: "auto" },
    workspaces: [{ id: "preview", root: `${homedir()}/preview-project`,
      profiles: profile === "edit" ? ["review", "edit"] : ["review"],
      ...(remove ? { codebuddyNativeDeletePreview: true } : { codebuddyWritePreview: true }) }],
  });
  assert.equal(validateConfigObject(configured("edit", { mode: "cli-login" })).ok, true);
  assert.equal(validateConfigObject(configured("edit", { mode: "cli-login" }, true)).ok, true);
  const deleteInReview = validateConfigObject(configured("review", { mode: "cli-login" }, true));
  assert.ok(!deleteInReview.ok && deleteInReview.issues.some((issue) => issue.includes("codebuddyNativeDeletePreview")));
  for (const config of [configured("review", { mode: "cli-login" }),
    configured("edit", { mode: "credential-file", file: "/absolute/cb-auth.json" })]) {
    const invalid = validateConfigObject(config);
    assert.ok(!invalid.ok && invalid.issues.some((issue) => issue.includes("codebuddyWritePreview")));
  }
});

test("Qoder 登记命令需要本机登录和隔离，review 无需启用 Write", () => {
  const configured = (mode: "auto" | "off", auth: Record<string, unknown>) => withConfig((config) => {
    const backends = config["backends"] as Record<string, unknown>;
    backends["qoder"] = {
      adapter: "qoder-sdk", enabled: true, pinnedVersion: QODER_PINNED_CLI_VERSION, executable: "/opt/homebrew/bin/qodercli",
      auth, models: { default: "qfmodel", allowed: ["qfmodel"] },
    };
    config["isolation"] = { mode };
    config["workspaces"] = [{ id: "preview", root: `${homedir()}/preview-project`, profiles: ["review"],
      commandPreview: [{ id: "test", backend: "qoder", executable: "/usr/bin/true", args: [], timeoutMs: 1_000 }] }];
  });
  assert.equal(validateConfigObject(configured("auto", { mode: "cli-login" })).ok, true);
  for (const config of [configured("off", { mode: "cli-login" }),
    configured("auto", { mode: "credential-file", file: "/absolute/qoder-auth.json" })]) {
    const invalid = validateConfigObject(config);
    assert.ok(!invalid.ok && invalid.issues.some((issue) => issue.includes("commandPreview")));
  }
});

test("Qoder 自动审批配置只接受当前 review 工作区登记的命令和工具", () => {
  const config = withConfig((draft) => {
    const backends = draft["backends"] as Record<string, unknown>;
    backends["qoder"] = {
      adapter: "qoder-sdk", enabled: true, pinnedVersion: QODER_PINNED_CLI_VERSION, executable: "/opt/homebrew/bin/qodercli",
      auth: { mode: "cli-login" }, approvals: { mode: "platform_auto" }, models: { default: "qfmodel", allowed: ["qfmodel"] },
    };
  }) as Record<string, unknown>;
  const command = { id: "test", backend: "qoder", executable: "/usr/bin/true", args: [], timeoutMs: 1_000 };
  const workspace = {
    id: "preview", root: `${homedir()}/preview-project`, profiles: ["review"],
    commandPreview: [command], qoderAutoApproval: { commandIds: ["test"] },
    qoderCommandTools: [{ id: "node", executable: process.execPath }],
  };
  const configured = { ...config, isolation: { mode: "auto" }, workspaces: [workspace] };
  assert.equal(validateConfigObject(configured).ok, true);
  for (const invalid of [
    { ...workspace, profiles: ["edit"] },
    { ...workspace, commandPreview: [{ ...command, backend: "opencode" }] },
    { ...workspace, qoderAutoApproval: { commandIds: ["test"], paths: ["docs/**"] } },
    { ...workspace, qoderCommandTools: [{ id: "node", executable: "node" }] },
  ]) {
    assert.equal(validateConfigObject({ ...configured, workspaces: [invalid] }).ok, false);
  }
  assert.equal(validateConfigObject({ ...configured, isolation: { mode: "off" } }).ok, false);
});

test("混合审批需要独立模型、实际后端和可停住原生请求的审批模式", () => {
  const config = withCodebuddy((entry) => { entry["enabled"] = true; }) as Record<string, unknown>;
  const backends = config["backends"] as Record<string, unknown>;
  const qoder = {
    adapter: "qoder-sdk", enabled: true, pinnedVersion: QODER_PINNED_CLI_VERSION, executable: "/opt/homebrew/bin/qodercli",
    auth: { mode: "cli-login" }, approvals: { mode: "operator" }, models: { default: "qfmodel", allowed: ["qfmodel"] },
  };
  backends["qoder"] = qoder;
  const workspace = {
    id: "preview", root: `${homedir()}/preview-project`, profiles: ["edit"], modelApprovalBackends: ["codebuddy", "opencode", "qoder"],
  };
  const hybrid = { ...config, workspaces: [workspace], isolation: { mode: "auto" }, approvalReviewer: { model: "glm-5.3-flash" } };
  assert.equal(validateConfigObject(hybrid).ok, true);
  assert.equal(validateConfigObject({
    ...hybrid, isolation: { mode: "off" }, approvalReviewer: { ...hybrid.approvalReviewer, enabled: false },
  }).ok, true);
  for (const draft of [
    { ...hybrid, approvalReviewer: undefined },
    { ...hybrid, approvalReviewer: { model: "foreign/registered" } },
    { ...hybrid, isolation: { mode: "off" } },
    { ...hybrid, workspaces: [{ ...workspace, modelApprovalBackends: ["qoder", "qoder"] }] },
    { ...hybrid, backends: { ...backends, qoder: { ...qoder, enabled: false } } },
    { ...hybrid, backends: { ...backends, qoder: { ...qoder, approvals: { mode: "platform_auto" } } } },
  ]) {
    assert.equal(validateConfigObject(draft).ok, false);
  }
});

test("v2 的 `backend` 与 v3 的 `backends`/`defaultBackend` 混用被拒绝", () => {
  const mixed = withConfig((config) => {
    config["schemaVersion"] = 2;
    config["backend"] = { adapter: "opencode-http", pinnedVersion: "1.18.32", modelProfiles: { default: { providerID: "minimax", modelID: "MiniMax-M3.1-Flash" } } };
  });
  const result = validateConfigObject(mixed);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.ok(result.issues.some((issue) => issue.includes("不能同时出现")));
  }
});

test("未知 schemaVersion 与未知未来版本被拒绝", () => {
  for (const version of [1, 4, 99]) {
    const result = validateConfigObject(withConfig((config) => {
      config["schemaVersion"] = version;
    }));
    assert.equal(result.ok, false, `schemaVersion=${version} 应被拒绝`);
    if (!result.ok) assert.ok(result.issues.some((issue) => issue.includes("schemaVersion")));
  }
});

test("拒绝未知字段（防止夹带凭证或执行参数）", () => {
  const result = validateConfigObject(withConfig((config) => {
    config["apiKey"] = "sk-xxx";
  }));
  assert.equal(result.ok, false);
});

test("backends 键只接受三个固定 ID，别名/任意键被拒绝", () => {
  const aliased = withConfig((config) => {
    const backends = config["backends"] as Record<string, unknown>;
    backends["my-agent"] = backends["opencode"];
  });
  const result = validateConfigObject(aliased);
  assert.equal(result.ok, false);
  if (!result.ok) assert.ok(result.issues.some((issue) => issue.includes("backends")));
});

test("defaultBackend 必须指向已配置且启用的后端", () => {
  const missing = validateConfigObject(withConfig((config) => {
    config["defaultBackend"] = "codebuddy";
  }));
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.ok(missing.issues.some((issue) => issue.includes("defaultBackend")));

  // default 指向已配置但禁用的后端：拒绝。
  const disabledDefault = JSON.parse(JSON.stringify(withCodebuddy((entry) => {
    entry["enabled"] = false;
  }))) as Record<string, unknown>;
  disabledDefault["defaultBackend"] = "codebuddy";
  const result = validateConfigObject(disabledDefault);
  assert.equal(result.ok, false);
  if (!result.ok) assert.ok(result.issues.some((issue) => issue.includes("禁用")));
})

test("CodeBuddy/Qoder 项接受原生单段模型 ID，拒绝双段/URL/路径/控制字符", () => {
  const valid = validateConfigObject(withCodebuddy());
  assert.equal(valid.ok, true, "合法的 codebuddy 项应通过");

  for (const bad of ["minimax/MiniMax-M3", "https://example.invalid/m", "/absolute/path", "glm 5.3", "glm\n5.3", " glm-5.3 "]) {
    const result = validateConfigObject(withCodebuddy((entry) => {
      (entry["models"] as Record<string, unknown>)["default"] = bad;
      (entry["models"] as Record<string, unknown>)["allowed"] = [bad];
    }));
    assert.equal(result.ok, false, `模型 ID ${JSON.stringify(bad)} 应被拒绝`);
  }

  const defaultNotInAllowed = validateConfigObject(withCodebuddy((entry) => {
    (entry["models"] as Record<string, unknown>)["allowed"] = ["glm-5.3"];
    (entry["models"] as Record<string, unknown>)["default"] = "glm-5.3-flash";
  }));
  assert.equal(defaultNotInAllowed.ok, false, "default 不在 allowed 内应被拒绝");

  const duplicated = validateConfigObject(withCodebuddy((entry) => {
    (entry["models"] as Record<string, unknown>)["allowed"] = ["glm-5.3", "glm-5.3"];
  }));
  assert.equal(duplicated.ok, false, "allowed 重复项应被拒绝");
});

test("新后端项不接受 OpenCode 的 provider 字段或凭证字段", () => {
  const withProvider = validateConfigObject(withCodebuddy((entry) => {
    entry["modelProfiles"] = { default: { providerID: "minimax", modelID: "MiniMax-M3.1-Flash" } };
  }));
  assert.equal(withProvider.ok, false);

  const withToken = validateConfigObject(withCodebuddy((entry) => {
    entry["apiKey"] = "sk-xxx";
  }));
  assert.equal(withToken.ok, false);
});

test("认证只接受两种模式，credential-file 必须是绝对路径且不接受明文 token", () => {
  const fileAuth = validateConfigObject(withCodebuddy((entry) => {
    entry["auth"] = { mode: "credential-file", file: "/absolute/private/codebuddy-auth.json" };
  }));
  assert.equal(fileAuth.ok, true);

  const relative = validateConfigObject(withCodebuddy((entry) => {
    entry["auth"] = { mode: "credential-file", file: "relative/auth.json" };
  }));
  assert.equal(relative.ok, false);

  const inlineToken = validateConfigObject(withCodebuddy((entry) => {
    entry["auth"] = { mode: "credential-file", file: "/absolute/a.json", token: "sk-xxx" };
  }));
  assert.equal(inlineToken.ok, false);

  const unknownMode = validateConfigObject(withCodebuddy((entry) => {
    entry["auth"] = { mode: "env" };
  }));
  assert.equal(unknownMode.ok, false);
});

test("Qoder 项按自身 schema 校验，pinnedVersion 与基线锁定一致", () => {
  const result = validateConfigObject(withConfig((config) => {
    const backends = config["backends"] as Record<string, unknown>;
    backends["qoder"] = {
      adapter: "qoder-sdk",
      enabled: false,
      pinnedVersion: QODER_PINNED_CLI_VERSION,
      executable: "/opt/homebrew/bin/qodercli",
      auth: { mode: "credential-file", file: "/absolute/private/qoder-pat.json" },
      models: { default: "qoder-max", allowed: ["qoder-max", "qoder-flash"] },
    };
  }));
  assert.equal(result.ok, true);
  if (result.ok) {
    const qoder = result.config.backends["qoder"];
    assert.ok(qoder && qoder.adapter === "qoder-sdk");
  }

  const wrongPin = validateConfigObject(withConfig((config) => {
    const backends = config["backends"] as Record<string, unknown>;
    backends["qoder"] = {
      adapter: "qoder-sdk",
      enabled: false,
      pinnedVersion: "0.0.1",
      executable: "/opt/homebrew/bin/qodercli",
      auth: { mode: "cli-login" },
      models: { default: "qoder-max", allowed: ["qoder-max"] },
    };
  }));
  assert.equal(wrongPin.ok, false, "未锁定的 CLI 版本应被拒绝");
});

test("旧 adapter（zcode-acp）被明确拒绝，不做静默升级", () => {
  const oldAdapter = withConfig((config) => {
    opencodeOf(config)["adapter"] = "zcode-acp";
  });
  const result = validateConfigObject(oldAdapter);
  assert.equal(result.ok, false);
});

test("拒绝过宽的工作区根", () => {
  for (const root of ["/", homedir(), "/Users", `${tmpdir()}/proj`, "relative/path"]) {
    const result = validateConfigObject(withConfig((config) => {
      (config["workspaces"] as Array<Record<string, unknown>>)[0] = {
        id: "demo",
        root,
        profiles: ["review"],
      };
    }));
    assert.equal(result.ok, false, `root=${root} 应被拒绝`);
  }
});

test("checkWorkspaceRoot 的判定与错误文案", () => {
  assert.match(checkWorkspaceRoot("/") ?? "", /根目录/);
  assert.match(checkWorkspaceRoot(homedir()) ?? "", /主目录/);
  assert.match(checkWorkspaceRoot(`${tmpdir()}/x`) ?? "", /TMPDIR/);
  assert.match(checkWorkspaceRoot("rel/dir") ?? "", /绝对路径/);
  assert.equal(checkWorkspaceRoot("/opt/zb-demo"), null);
});

test("重复 workspace id 与重复 profile 被拒绝", () => {
  const duplicated = withConfig((config) => {
    config["workspaces"] = [
      { id: "demo", root: "/opt/zb-a", profiles: ["review"] },
      { id: "demo", root: "/opt/zb-b", profiles: ["review"] },
    ];
  });
  const result = validateConfigObject(duplicated);
  assert.equal(result.ok, false);
  if (!result.ok) assert.ok(result.issues.some((issue) => issue.includes("重复的 id")));

  const doubled = withConfig((config) => {
    (config["workspaces"] as Array<Record<string, unknown>>)[0] = {
      id: "demo",
      root: "/opt/zb-a",
      profiles: ["review", "review"],
    };
  });
  const doubledResult = validateConfigObject(doubled);
  assert.equal(doubledResult.ok, false);
});

test("HTTP 只允许 loopback 绑定", () => {
  const result = validateConfigObject(withConfig((config) => {
    config["transport"] = { stdio: true, http: { enabled: true, bind: "0.0.0.0" } };
  }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.ok(result.issues.some((issue) => issue.includes("loopback")));
});

test("v3 配置接受精确的 OpenCode V1 基线和 V2 稳定版", () => {
  for (const [pinnedVersion, protocol] of [["1.18.32", "v1"], ["2.0.0", "v2"], ["2.4.3", "v2"], ["2.10.15", "v2"]] as const) {
    const result = validateConfigObject(withConfig((config) => {
      opencodeOf(config)["pinnedVersion"] = pinnedVersion;
    }));
    assert.ok(result.ok, pinnedVersion);
    assert.equal(result.config.backends.opencode?.pinnedVersion, pinnedVersion);
    assert.equal(opencodeProtocol(pinnedVersion), protocol);
  }
  for (const pinnedVersion of [
    "^1.18.32", "~1.18.32", "1.18.33", "1.19.0", "latest", "^2.4.3",
    "2.4.3-rc.1", "2.4.3+build", "2.04.3", "2.4.03", "v2.4.3", "2.4.3\n", "3.0.0",
  ]) {
    const result = validateConfigObject(withConfig((config) => {
      opencodeOf(config)["pinnedVersion"] = pinnedVersion;
    }));
    assert.equal(result.ok, false, `pinnedVersion=${pinnedVersion} 应被拒绝`);
    assert.equal(opencodeProtocol(pinnedVersion), null);
  }
});

test("modelProfiles 必须是受控 provider/model 映射，不能夹带 URL 或凭证", () => {
  const withoutDefault = withConfig((config) => {
    opencodeOf(config)["modelProfiles"] = {
      fast: { providerID: "minimax", modelID: "MiniMax-M3.1-Flash" },
    };
  });
  const missing = validateConfigObject(withoutDefault);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.ok(missing.issues.some((issue) => issue.includes("default")));

  const credential = withConfig((config) => {
    opencodeOf(config)["modelProfiles"] = {
      default: { providerID: "minimax", modelID: "MiniMax-M3.1-Flash", apiKey: "sk-xxx" },
    };
  });
  assert.equal(validateConfigObject(credential).ok, false);

  const arbitraryUrl = withConfig((config) => {
    opencodeOf(config)["modelProfiles"] = {
      default: { providerID: "https://example.invalid", modelID: "MiniMax-M3.1-Flash" },
    };
  });
  assert.equal(validateConfigObject(arbitraryUrl).ok, false);
});

test("配置常量与样例保持一致", () => {
  const config = configTemplate();
  assert.equal(CONFIG_SCHEMA_VERSION, 3);
  assert.equal(config.schemaVersion, CONFIG_SCHEMA_VERSION);
  const opencode = config.backends["opencode"];
  assert.ok(opencode);
  assert.equal(opencode.adapter, OPENCODE_ADAPTER_ID);
  assert.equal(opencode.pinnedVersion, OPENCODE_PINNED_VERSION);
});
