// Attaches a human-readable name/explanation/suggested-checks to an already-
// scored story (see scoring.js) by walking the pattern library. Never
// affects WHETHER something scores or how high -- scoring runs purely off
// whatever joint_type strings actually show up in events, so a brand-new,
// unnamed alert type still scores correctly and just falls through to the
// Generic fallback pattern (always present, priority 1000).

function fillTemplate(template, story) {
  if (!template) return null;
  return template
    .replace(/\{user\}/g, story.userName || '(unknown user)')
    .replace(/\{client\}/g, story.customerName || '(unknown client)')
    .replace(/\{jointType\}/g, story.repJointType || story.spreadJointType || story.chainTypes?.[0] || '')
    .replace(/\{count\}/g, String(story.repCount || story.spreadUserCount || story.chainTypes?.length || story.allEvents?.length || ''));
}

function matchesChainSubset(story, pattern) {
  if (!pattern.requiredGroups || pattern.requiredGroups.length === 0) return false;
  const chainTypeSet = new Set(story.chainTypes);
  return pattern.requiredGroups.every((group) => group.some((type) => chainTypeSet.has(type)));
}

function matchesSameTypeThreshold(story, pattern) {
  if (!story.repJointType || !story.repCount) return false;
  if (pattern.jointTypes && pattern.jointTypes.length > 0 && !pattern.jointTypes.includes(story.repJointType)) return false;
  const threshold = pattern.minOccurrences ?? 1;
  return story.repCount >= threshold;
}

function matchesSameTypeSpread(story, pattern) {
  if (!story.spreadJointType || !story.spreadUserCount) return false;
  if (pattern.jointTypes && pattern.jointTypes.length > 0 && !pattern.jointTypes.includes(story.spreadJointType)) return false;
  const threshold = pattern.minDistinctUsers ?? 1;
  return story.spreadUserCount >= threshold;
}

function matchesThreatIntel(story, pattern) {
  if (!story.majorThreatTypes || story.majorThreatTypes.length === 0) return false;
  if (!pattern.jointTypes || pattern.jointTypes.length === 0) return true;
  return story.majorThreatTypes.some((type) => pattern.jointTypes.includes(type));
}

function patternMatches(story, pattern) {
  switch (pattern.matchMode) {
    case 'chain_subset':
      return matchesChainSubset(story, pattern);
    case 'same_type_threshold':
      return matchesSameTypeThreshold(story, pattern);
    case 'same_type_spread':
      return matchesSameTypeSpread(story, pattern);
    case 'threat_intel':
      return matchesThreatIntel(story, pattern);
    case 'fallback':
      return true;
    default:
      return false;
  }
}

// `patterns` must already be sorted by priority ascending (db.js's
// listActivePatterns() does this) -- returns the first match, one pattern
// per story by design (keeps the UI simple: one name, one explanation).
function matchPattern(story, patterns) {
  for (const pattern of patterns) {
    if (patternMatches(story, pattern)) {
      return {
        id: pattern.id,
        name: pattern.name,
        explanation: fillTemplate(pattern.explanationTemplate, story) || pattern.description || null,
        suggestedChecks: pattern.suggestedChecks || null,
      };
    }
  }
  return null;
}

module.exports = { matchPattern, patternMatches };
