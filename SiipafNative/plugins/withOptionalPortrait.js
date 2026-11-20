/**
 * Écran en portrait déclaré facultatif (refus de Google Play du 20/11) : « orientation: portrait » (app.json) pose
 * android:screenOrientation="portrait" sur l'activité, dont Google Play déduit l'exigence matérielle
 * android.hardware.screen.portrait. Les tablettes, ordinateurs et casques Android XR qui ne la déclarent pas ne pouvaient
 * pas installer l'application. L'application reste affichée en portrait ; seule l'exigence devient facultative.
 * Écrit à chaque « npx expo prebuild » dans android/app/src/main/AndroidManifest.xml.
 */
const { withAndroidManifest } = require('@expo/config-plugins');

const FEATURES = ['android.hardware.screen.portrait'];

module.exports = function withOptionalPortrait(config) {
  return withAndroidManifest(config, cfg => {
    const manifest = cfg.modResults.manifest;
    manifest['uses-feature'] = manifest['uses-feature'] || [];
    for (const name of FEATURES) {
      const existing = manifest['uses-feature'].find(f => f.$?.['android:name'] === name);
      if (existing) existing.$['android:required'] = 'false';
      else manifest['uses-feature'].push({ $: { 'android:name': name, 'android:required': 'false' } });
    }
    return cfg;
  });
};
