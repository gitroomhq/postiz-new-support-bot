import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  PermissionFlagsBits,
} from "discord.js";
import { SettingsStore } from "../config/SettingsStore";
import { httpsBase } from "../auth/oidc/WebSignIn";

// The Discord half of the web panels: the "Open Web Panel" and "Open Web
// Dashboard" buttons answer with a link to the page. Signing in happens on the
// page, through the identity provider; nothing is minted or confirmed here.
export class AdminPanelDiscord {
  constructor(private settings: SettingsStore) {}

  async handleButton(interaction: ButtonInteraction): Promise<boolean> {
    const id = interaction.customId;
    const path = id === "adminpanel_open" || id === "adminpanel_open_intercom" ? "/panel/config" : id === "dashpanel_open" ? "/panel" : null;
    if (!path) return false;
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      await interaction.reply({ content: "Administrator permission required.", flags: 64 });
      return true;
    }
    const base = httpsBase(this.settings.resolvedPublicBaseUrl());
    if (!base) {
      await interaction.reply({ content: "Set the public URL first (/config → Billing → Webhooks).", flags: 64 });
      return true;
    }
    await interaction.reply({
      content: "Sign in with your Postiz account.",
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(`${base}${path}`).setLabel(path === "/panel" ? "Open web dashboard" : "Open web panel")
        ),
      ],
      flags: 64,
    });
    return true;
  }
}
