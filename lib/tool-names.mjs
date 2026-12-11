// The implementation keys also identify persisted cursors and budget rules.
// Publish one name per tool, but still accept calls saved before the rename.
const publicNames = new Map([
  ['nue_mcp_search_web', 'nue_mcp_search_with_controls'],
  ['nue_mcp_search_developer', 'nue_mcp_search_dev_sources'],
  ['nue_mcp_read_output', 'nue_mcp_read_saved_output'],
  ['nue_mcp_research', 'nue_mcp_research_job'],
]);

export function publicToolName(name) {
  return publicNames.get(name) ?? name;
}

// Normalize the request envelope only. Keep arguments, request metadata and
// the SDK's normal toolset lookup, validation and cancellation paths intact.
export function publicToolRequest(message) {
  if (message.method !== 'tools/call') return message;
  const name = publicNames.get(message.params?.name);
  return name ? { ...message, params: { ...message.params, name } } : message;
}
