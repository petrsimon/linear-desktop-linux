// A missing scanner is a failed check, not a skip. Skipping has to be explicit
// (--skip-check) so a build machine without the tools cannot look clean.

export const INSTALL_HINTS = {
  osslsigncode: 'Install the osslsigncode package.',
  freshclam: 'Install ClamAV (the freshclam and clamscan commands).',
  clamscan: 'Install ClamAV (the freshclam and clamscan commands).',
  trivy: 'Install trivy (https://trivy.dev).',
};

export function missingTool(id, command) {
  return {
    id,
    status: 'fail',
    summary: `"${command}" is required for --scan but not installed. ${INSTALL_HINTS[command]}`,
    details: { missingTool: command },
  };
}

export function isEnoent(error) {
  return error?.code === 'ENOENT';
}
