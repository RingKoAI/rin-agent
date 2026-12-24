export interface SkillMetadata {
  readonly name: string;
  readonly description: string;
  readonly path: string;
}

export class SkillRegistry {
  private readonly skills = new Map<string, SkillMetadata>();

  register(skill: SkillMetadata): void {
    const name = skill.name.trim();
    if (!name || !skill.path.trim()) {
      throw new RangeError("Skill name and path must be non-empty.");
    }
    this.skills.set(name, { ...skill, name });
  }

  get(name: string): SkillMetadata | undefined {
    return this.skills.get(name);
  }

  list(): SkillMetadata[] {
    return [...this.skills.values()];
  }
}
