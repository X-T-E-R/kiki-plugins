import { toolDefinitions } from './lib/tool-definitions.mjs';
import { createCloudRunnerService } from './lib/service.mjs';

const service = createCloudRunnerService();

const handlers = {
  cloud_runners: (args, context) => service.cloudRunners(args, context),
  cloud_dispatch: (args, context) => service.cloudDispatch(args, context),
  cloud_task: (args, context) => service.cloudTask(args, context),
  cloud_collect: (args, context) => service.cloudCollect(args, context),
};

export function register(api) {
  for (const definition of toolDefinitions) {
    const handler = handlers[definition.name];
    api.registerTool(definition, async (args, context) => {
      try {
        const result = await handler(args ?? {}, context ?? {});
        return {
          output: JSON.stringify(result, null, 2),
          ...(result?.ok === false ? { isError: true } : {}),
        };
      } catch (error) {
        return {
          output: JSON.stringify(
            {
              ok: false,
              error: {
                code: error?.code || 'internal_error',
                message: error instanceof Error ? error.message : String(error),
              },
            },
            null,
            2,
          ),
          isError: true,
        };
      }
    });
  }
}
