/**
 * 仅用于离线测试的替身：@deepseek-ai/dsh-tools/pipeline 的两个导出（基线 0.2.3-alpha.4）。
 * 真实宿主里它们跑完整执行管线（参数校验 → pre-execute 守卫 → 工具 execute → 输出校验）；
 * 这里只保留本仓需要断言的那部分语义：
 *   - arguments 是 JSON 字符串，解析失败 ⇒ 该条 isError 结果；
 *   - 定义只由 pipeline.source.get(name, scope, toolStep) 解析（alpha.4 删掉了第三参与
 *     tools.view 读法），解析不到 ⇒ 该条 isError（真实宿主是 UNKNOWN_TOOL）；
 *   - source.reject(exec) 给出拒绝原因时 ⇒ 该条 isError（admission / guard 的等价物）；
 *   - 目标工具的参数不合 schema ⇒ 该条 isError（真实宿主把 ToolArgsError 变成结果，不抛）；
 *   - 工具 execute 抛错 ⇒ 该条 isError。
 * guards / 输出 schema 校验没有本仓可断言的行为，不模拟。
 */

export class ToolExecutionPipeline {
  /** alpha.4：source 必需 —— 定义解析完全交给调用方（闸门转发用 registrations.get 实现）。 */
  constructor(ctx, source) {
    this.ctx = ctx;
    this.source = source;
  }
}

const fail = (text) => ({ content: [{ type: "text", text: "Error: " + text }], isError: true });

const typeNameOf = (value) => (Array.isArray(value) ? "array" : value === null ? "null" : typeof value);

/** 极简参数校验：只覆盖测试里用得到的 required / type。 */
export function invalidArguments(parameters, args) {
  if (!parameters || typeof parameters !== "object") return undefined;
  const required = Array.isArray(parameters.required) ? parameters.required : [];
  const properties = parameters.properties && typeof parameters.properties === "object" ? parameters.properties : {};
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(args || {}, key)) return 'missing required property "' + key + '"';
  }
  for (const [key, schema] of Object.entries(properties)) {
    if (!Object.prototype.hasOwnProperty.call(args || {}, key)) continue;
    if (!schema || typeof schema.type !== "string") continue;
    if (typeNameOf(args[key]) !== schema.type) {
      return '"' + key + '" should be ' + schema.type + ", got " + typeNameOf(args[key]);
    }
  }
  return undefined;
}

/**
 * 测试钩子：让接下来 N 次 executeToolBatch 直接抛宿主的批量委派失败。
 *
 * 生产体检（2026-11-14）实测这条报错在 gate_load(skill) / gate_invoke 上共出现
 * 95 次，且重试一次就能成 —— gate 侧加「只在文案命中时重试一次」的补偿，这里提供可复现的注入点。
 */
let failNextBatch = 0;
export function failBatchTimes(times) {
  failNextBatch = Number(times) || 0;
}

/** alpha.4 的批量入口：只有 (input, pipeline) 两参；input.toolStep 是这一步的 admission。 */
export async function executeToolBatch(input, pipeline) {
  if (failNextBatch > 0) {
    failNextBatch -= 1;
    throw new Error("Tool batch execution failed");
  }
  const calls = input && Array.isArray(input.calls) ? input.calls : [];
  const source = pipeline && pipeline.source;
  const resolve = (name) => {
    if (source === undefined || source === null || typeof source.get !== "function") return undefined;
    try { return source.get(name, input.agent, input.toolStep); } catch { return undefined; }
  };
  const results = [];
  for (const call of calls) {
    let args;
    try { args = JSON.parse(call.arguments === undefined ? "{}" : call.arguments); }
    catch { results.push({ id: call.id, result: fail("invalid arguments: 不是合法 JSON") }); continue; }
    const definition = resolve(call.name);
    if (definition === undefined) {
      results.push({ id: call.id, result: fail("UNKNOWN_TOOL: " + call.name) });
      continue;
    }
    const exec = {
      callId: call.id, name: call.name, arguments: args, signal: input.signal, agent: input.agent, toolStep: input.toolStep, definition,
    };
    if (typeof source.reject === "function") {
      let rejection;
      try { rejection = source.reject(exec); } catch (error) { rejection = error; }
      if (rejection !== undefined && rejection !== null) {
        results.push({ id: call.id, result: fail(String((rejection && rejection.message) || rejection)) });
        continue;
      }
    }
    const invalid = invalidArguments(definition.parameters, args);
    if (invalid !== undefined) {
      results.push({ id: call.id, result: fail("invalid arguments: " + invalid) });
      continue;
    }
    try {
      const value = await definition.execute(args, exec);
      results.push({ id: call.id, result: value });
    } catch (error) {
      results.push({ id: call.id, result: fail(String((error && error.message) || error)) });
    }
  }
  return { results };
}
