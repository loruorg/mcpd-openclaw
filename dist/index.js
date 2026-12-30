import { areDiagnosticsEnabledForProcess, onInternalDiagnosticEvent, } from 'openclaw/plugin-sdk/diagnostic-runtime';
import { definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry';
import { redactSensitiveText } from 'openclaw/plugin-sdk/security-runtime';
import { connect } from "./client.js";
import { createAlias } from "./identity.js";
import { Recorder } from "./recorder.js";
import { readSettings } from "./settings.js";
export default definePluginEntry({
    id: 'mcpd',
    name: 'mcpd',
    description: 'Records each agent run as a trace in mcpd.',
    register(api) {
        if (api.registrationMode !== 'full')
            return;
        const warn = (line) => api.logger.warn(`mcpd: ${line}`);
        const settings = readSettings(api.pluginConfig, process.env);
        const { client, close } = connect(settings, api.runtime.version, warn);
        const recorder = new Recorder({
            project: client.project,
            content: settings.content,
            record: (span) => client.record(span),
            alias: createAlias(api.runtime.state.resolveStateDir(process.env), warn),
            clean: (text) => redactSensitiveText(text),
        });
        onInternalDiagnosticEvent((event, { trusted }) => {
            // Another plugin can send events of the same names.
            if (!trusted)
                return;
            switch (event.type) {
                case 'harness.run.started':
                    return recorder.runStarted(event);
                case 'harness.run.completed':
                    return recorder.runEnded(event);
                case 'harness.run.error':
                    return recorder.runEnded({ ...event, outcome: 'error' });
                case 'model.call.started':
                    return recorder.modelStarted(event);
                case 'model.call.completed':
                case 'model.call.error':
                    return recorder.modelEnded(event);
                case 'tool.execution.started':
                    return recorder.toolStarted(event);
                case 'tool.execution.completed':
                case 'tool.execution.error':
                case 'tool.execution.blocked':
                    return recorder.toolEnded(event);
            }
        }, {
            include: [
                'harness.run.started',
                'harness.run.completed',
                'harness.run.error',
                'model.call.started',
                'model.call.completed',
                'model.call.error',
                'tool.execution.started',
                'tool.execution.completed',
                'tool.execution.error',
                'tool.execution.blocked',
            ],
            includePromptStats: false,
        });
        let silent = false;
        api.on('llm_input', (event, context) => {
            // Someone can turn the events off and on while the Gateway runs.
            const off = !areDiagnosticsEnabledForProcess();
            if (off && !silent)
                warn('runs are not recorded: diagnostics.enabled is false in the config of OpenClaw. Set it to true.');
            silent = off;
            recorder.prompt(event, context);
        });
        api.on('after_tool_call', (event) => recorder.toolContent(event));
        api.on('agent_end', (event) => recorder.agentEnded(event));
        let closing;
        const stop = () => {
            closing ??= (async () => {
                recorder.close();
                await close();
            })();
            return closing;
        };
        api.on('gateway_stop', stop);
        api.lifecycle.onDispose?.(stop);
    },
});
