/**
 * define-tool.js —— 拿 `defineTool`，拿不到就自己造一个够用的。
 *
 * 宿主包 `@deepseek-ai/dsh-tools` 是 **peerDependency（可选）**：
 * 装在宿主进程里时它一定在，但用 `npm pack` 出来的裸包里没有。
 * 三跳顺序：真包 → `DSH_TOOLS_PATH` 指的文件 → 内置兜底。
 *
 * 兜底只少一件事：**运行时参数校验**。schema 照样会交给宿主，
 * 所以模型看到的是同一份参数说明；只是参数给错时不会在这里报错，
 * 而是流到 handler 里自己失败 —— 我们的 handler 都做了兜底，可以接受。
 */

/** 从 DSH 宿主加载 defineTool。 */
export async function loadDefineTool() {
  try {
    const mod = await import('@deepseek-ai/dsh-tools');
    if (typeof mod?.defineTool === 'function') return mod.defineTool;
    if (typeof mod?.default === 'function') return mod.default;
  } catch {
    // 继续走下一跳
  }
  const custom = process.env.DSH_TOOLS_PATH;
  if (custom) {
    try {
      const mod = await import(custom);
      if (typeof mod?.defineTool === 'function') return mod.defineTool;
      if (typeof mod?.default === 'function') return mod.default;
    } catch {
      // 继续
    }
  }
  return defineToolCompat;
}

/**
 * 把 `{a:{type:'string',required:true}}` 这种简写折成 JSON Schema。
 *
 * 只处理我们真用到的形状：type / enum / description / items / properties /
 * required / default / minimum / maximum。不追求完备 —— 完备的版本在宿主包里。
 */
export function parametersToJsonSchema(parameters = {}) {
  if (!parameters || typeof parameters !== 'object') {
    return { type: 'object', properties: {}, additionalProperties: false };
  }
  // 已经是 JSON Schema 了（有 properties 键）
  if (parameters.type === 'object' && parameters.properties) return parameters;

  const properties = {};
  const required = [];
  for (const [key, raw] of Object.entries(parameters)) {
    const spec = raw && typeof raw === 'object' ? { ...raw } : { type: 'string' };
    if (spec.required === true) required.push(key);
    delete spec.required;
    if (spec.type === 'json') delete spec.type;
    if (spec.items) spec.items = parametersToJsonSchema(spec.items);
    if (spec.properties) {
      spec.type = spec.type ?? 'object';
      Object.assign(spec, parametersToJsonSchema(spec));
    }
    properties[key] = spec;
  }
  const schema = { type: 'object', properties, additionalProperties: false };
  if (required.length > 0) schema.required = required;
  return schema;
}

function outputSchemaToJsonSchema(schema) {
  if (!schema || typeof schema !== 'object') return { type: 'object' };
  const out = { ...schema };
  if (out.properties && typeof out.properties === 'object') {
    const props = {};
    for (const [k, v] of Object.entries(out.properties)) {
      props[k] = v && typeof v === 'object' ? outputSchemaToJsonSchema(v) : v;
    }
    out.properties = props;
  }
  if (out.items) out.items = outputSchemaToJsonSchema(out.items);
  return out;
}

/**
 * 兜底 defineTool：规整参数、把 output 变成宿主认的形状、原样返回定义。
 * 不做运行时校验（真包会做）。
 */
export function defineToolCompat(definition) {
  if (!definition || typeof definition.name !== 'string') {
    throw new TypeError('defineTool: name 必须是字符串');
  }
  if (typeof definition.execute !== 'function') {
    throw new TypeError(`defineTool(${definition.name}): execute 必须是函数`);
  }
  const output = definition.output ?? {};
  return {
    ...definition,
    parameters: parametersToJsonSchema(definition.parameters),
    output: {
      schema: outputSchemaToJsonSchema(output.schema),
      render: typeof output.render === 'function' ? output.render : () => [],
      ...(typeof output.presentationMeta === 'function'
        ? { presentationMeta: output.presentationMeta }
        : {}),
    },
  };
}
