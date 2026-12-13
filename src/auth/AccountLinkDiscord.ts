import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  ModalSubmitInteraction,
  TextInputBuilder,
  TextInputStyle,
  type MessageActionRowComponentBuilder,
} from "discord.js";
import type { OAuthManager } from "./OAuthManager";
import { embed as makeEmbed, COLORS } from "../util/embeds";

export const LINK_CODE_BUTTON = "auth_link_code:";
export const LINK_CODE_MODAL = "auth_link_code_modal";

type Components = ActionRowBuilder<MessageActionRowComponentBuilder>[];

// The Discord half of the Postiz account link: the browser shows a code after
// the OAuth consent, and only the Discord user the link was started for can
// type it here. That is what keeps a link sent to someone else from attaching
// their Postiz account to the sender.
export class AccountLinkDiscord {
  constructor(
    private oauth: OAuthManager,
    // The Start Here menu a linked member gets (categories and Logout).
    private linkedMenu: (discordUserId: string) => Components
  ) {}

  prompt(discordUserId: string): { embeds: EmbedBuilder[]; components: ActionRowBuilder<ButtonBuilder>[] } {
    const embed = new EmbedBuilder()
      .setTitle("Enter the code from your browser")
      .setDescription("Your browser shows a code. Press **Enter code** and type it to finish linking your Postiz account.")
      .setColor(COLORS.brand)
      .setFooter({ text: "The code expires in 10 minutes." });
    const button = new ButtonBuilder()
      .setCustomId(`${LINK_CODE_BUTTON}${discordUserId}`)
      .setLabel("Enter code")
      .setStyle(ButtonStyle.Primary);
    return { embeds: [embed], components: [new ActionRowBuilder<ButtonBuilder>().addComponents(button)] };
  }

  async handleButton(interaction: ButtonInteraction): Promise<boolean> {
    if (!interaction.customId.startsWith(LINK_CODE_BUTTON)) return false;
    if (interaction.user.id !== interaction.customId.slice(LINK_CODE_BUTTON.length)) {
      await interaction.reply({ embeds: [makeEmbed("Only the original requester can use this.", COLORS.danger)], flags: 64 });
      return true;
    }
    if (!this.oauth.hasPendingLink(interaction.user.id)) {
      await interaction.reply({ embeds: [makeEmbed("No link is waiting for a code. Press **Start Here** again.", COLORS.warn)], flags: 64 });
      return true;
    }
    const input = new TextInputBuilder()
      .setCustomId("code")
      .setLabel("Code shown in your browser")
      .setStyle(TextInputStyle.Short)
      .setMinLength(8)
      .setMaxLength(9)
      .setPlaceholder("XXXX-XXXX")
      .setRequired(true);
    const modal = new ModalBuilder()
      .setCustomId(LINK_CODE_MODAL)
      .setTitle("Link your Postiz account")
      .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
    await interaction.showModal(modal);
    return true;
  }

  async handleModal(interaction: ModalSubmitInteraction): Promise<boolean> {
    if (interaction.customId !== LINK_CODE_MODAL) return false;
    // The invoker's own id: a code only ever completes the link started for them.
    const outcome = await this.oauth.completeLink(interaction.user.id, interaction.fields.getTextInputValue("code"));
    if (outcome === "linked") {
      const linked = { embeds: [], components: this.linkedMenu(interaction.user.id) };
      if (interaction.isFromMessage()) await interaction.update(linked);
      else await interaction.reply({ ...linked, flags: 64 });
      return true;
    }
    const text =
      outcome === "mismatch"
        ? "That code didn't match. Type it exactly as your browser shows it."
        : outcome === "locked_out"
          ? "Too many incorrect codes, so the link was dropped. Press **Start Here** again."
          : "No link is waiting for a code. Press **Start Here** again.";
    await interaction.reply({ embeds: [makeEmbed(text, COLORS.warn)], flags: 64 });
    return true;
  }
}
